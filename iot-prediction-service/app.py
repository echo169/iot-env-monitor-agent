"""CPU-only PM2.5 prediction API backed by three ONNX quantile models."""
from __future__ import annotations

import json
import os
from contextlib import asynccontextmanager
from pathlib import Path

import mysql.connector
import numpy as np
import onnxruntime as ort
import pandas as pd
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

load_dotenv()
MODEL_DIR = Path(os.environ.get("MODEL_DIR", "models"))
MAX_HORIZON = int(os.environ.get("MAX_HORIZON", "24"))
FEATURES: list[str] = []
MODELS: dict[str, dict[int, ort.InferenceSession]] = {}
METADATA: dict = {}


def connect():
    return mysql.connector.connect(host=os.environ.get("MYSQL_HOST", "127.0.0.1"), port=int(os.environ.get("MYSQL_PORT", 3306)), user=os.environ["MYSQL_USER"], password=os.environ["MYSQL_PASS"], database=os.environ["MYSQL_DB"])


def load_models():
    global FEATURES, MODELS, METADATA
    METADATA = json.loads((MODEL_DIR / "metadata.json").read_text(encoding="utf-8"))
    FEATURES = METADATA["features"]
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    max_horizon = int(METADATA["max_horizon"])
    MODELS = {
        name: {
            horizon: ort.InferenceSession(
                str(MODEL_DIR / f"pm25_{name}_h{horizon}.onnx"), options,
                providers=["CPUExecutionProvider"],
            )
            for horizon in range(1, max_horizon + 1)
        }
        for name in ("p10", "p50", "p90")
    }


def last_observations(device_id: str) -> pd.DataFrame:
    query = "SELECT created_at,pm25,pm10,temperature,humidity,wind_speed,pressure FROM device_dust WHERE device_id=%s ORDER BY created_at DESC LIMIT 48"
    with connect() as connection: frame = pd.read_sql(query, connection, params=(device_id,))
    if len(frame) < 24: raise HTTPException(422, "数据不足：至少需要最近 24 条环境监测站记录")
    frame["created_at"] = pd.to_datetime(frame["created_at"]); frame = frame.sort_values("created_at")
    for column in frame.columns.drop("created_at"): frame[column] = pd.to_numeric(frame[column], errors="coerce")
    return frame.interpolate(limit_direction="both").ffill().bfill()


def build_features(history: pd.DataFrame, future_time: pd.Timestamp, horizon: int) -> np.ndarray:
    pm25 = history.pm25
    row = {"pm25_lag_1":pm25.iloc[-1],"pm25_lag_2":pm25.iloc[-2],"pm25_lag_3":pm25.iloc[-3],"pm25_lag_6":pm25.iloc[-6],"pm25_lag_12":pm25.iloc[-12],"pm25_lag_24":pm25.iloc[-24],"pm25_mean_3":pm25.iloc[-3:].mean(),"pm25_mean_6":pm25.iloc[-6:].mean(),"pm25_std_6":pm25.iloc[-6:].std(),"pm10":history.pm10.iloc[-1],"temperature":history.temperature.iloc[-1],"humidity":history.humidity.iloc[-1],"wind_speed":history.wind_speed.iloc[-1],"pressure":history.pressure.iloc[-1],"hour_sin":np.sin(2*np.pi*future_time.hour/24),"hour_cos":np.cos(2*np.pi*future_time.hour/24),"dow_sin":np.sin(2*np.pi*future_time.dayofweek/7),"dow_cos":np.cos(2*np.pi*future_time.dayofweek/7),"horizon":horizon}
    return np.array([[row[key] for key in FEATURES]], dtype=np.float32)


def last_observations(device_id: str) -> pd.DataFrame:
    if not device_id.startswith("node_"):
        raise HTTPException(422, "This model supports LoRa node_1 through node_7 only.")
    lookback = max(METADATA.get("lags", [1]))
    query = (
        "SELECT created_at, pm25, pm10, temperature, humidity, co2, ch2o, tvoc "
        "FROM device_lora WHERE node_id=%s ORDER BY created_at DESC LIMIT %s"
    )
    with connect() as connection:
        frame = pd.read_sql(query, connection, params=(device_id, max(lookback * 2, 160)))
    if len(frame) < lookback:
        raise HTTPException(422, f"At least {lookback} recent LoRa rows are required.")
    frame["created_at"] = pd.to_datetime(frame["created_at"])
    frame = frame.sort_values("created_at")
    for column in frame.columns.drop("created_at"):
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    frame = frame.interpolate(limit=6, limit_direction="forward").dropna()
    if len(frame) < lookback:
        raise HTTPException(422, "Recent data has a gap too long for feature construction.")
    return frame


def build_features(history: pd.DataFrame, future_time: pd.Timestamp, horizon: int) -> np.ndarray:
    row: dict[str, float] = {}
    for lag in METADATA.get("lags", []):
        row[f"pm25_lag_{lag}"] = float(history.pm25.iloc[-lag])
    for window in METADATA.get("means", []):
        row[f"pm25_mean_{window}"] = float(history.pm25.iloc[-window:].mean())
    for window in METADATA.get("stds", []):
        row[f"pm25_std_{window}"] = float(history.pm25.iloc[-window:].std())
    for column in METADATA.get("exog", []):
        row[column] = float(history[column].iloc[-1])
    for feature in FEATURES:
        if feature.startswith("pm10_lag_"):
            row[feature] = float(history.pm10.iloc[-int(feature.rsplit("_", 1)[1])])
        elif "_delta_" in feature:
            column, lag = feature.rsplit("_delta_", 1)
            row[feature] = float(history[column].iloc[-1] - history[column].iloc[-int(lag)])
    row["pm10_pm25_gap"] = float(history.pm10.iloc[-1] - history.pm25.iloc[-1])
    row["hour_sin"] = np.sin(2 * np.pi * future_time.hour / 24)
    row["hour_cos"] = np.cos(2 * np.pi * future_time.hour / 24)
    row["dow_sin"] = np.sin(2 * np.pi * future_time.dayofweek / 7)
    row["dow_cos"] = np.cos(2 * np.pi * future_time.dayofweek / 7)
    row["horizon"] = float(horizon)
    return np.array([[row[key] for key in FEATURES]], dtype=np.float32)


class PredictionRequest(BaseModel):
    deviceId: str = Field(default="NBIOT_BC26")
    steps: int = Field(default=6, ge=1, le=24)


@asynccontextmanager
async def lifespan(_: FastAPI):
    load_models(); yield


app = FastAPI(title="IoT PM2.5 Prediction Service", lifespan=lifespan)

@app.get("/api/prediction/health")
def health(): return {"status":"ok","modelLoaded":bool(MODELS),"metrics":METADATA.get("metrics",{})}

@app.post("/api/prediction/pm25")
def predict(body: PredictionRequest):
    if not MODELS: raise HTTPException(503, "预测模型尚未加载")
    max_horizon = int(METADATA["max_horizon"])
    if body.steps > max_horizon:
        raise HTTPException(422, f"This model supports at most {max_horizon} steps.")
    history = last_observations(body.deviceId)
    latest = history.created_at.iloc[-1]
    step_size = pd.Timedelta(METADATA.get("resample", "5min"))
    calibration = METADATA["metrics"].get("calibration", 0)
    blend_by_horizon = METADATA.get("p50_blend_by_horizon", {})
    output=[]
    for step in range(1, body.steps+1):
        timestamp = latest + step_size * step
        inputs = build_features(history, timestamp, step)
        baseline = float(history.pm25.iloc[-1])
        residuals = {
            name: float(MODELS[name][step].run(
                None, {MODELS[name][step].get_inputs()[0].name: inputs}
            )[0].ravel()[0])
            for name in ("p10", "p50", "p90")
        }
        values = {name: baseline + residual for name, residual in residuals.items()}
        blend = float(blend_by_horizon.get(str(step), 1.0))
        values["p50"] = baseline + blend * residuals["p50"]
        lower=max(0,min(values["p10"],values["p50"])-calibration); upper=max(lower,max(values["p90"],values["p50"])+calibration); output.append({"time":timestamp.isoformat(),"value":round(values["p50"],2),"lower":round(lower,2),"upper":round(upper,2)})
    return {"status":"ok","deviceId":body.deviceId,"metric":"pm25","unit":"μg/m³","predictions":output,"model":METADATA.get("metrics",{})}
