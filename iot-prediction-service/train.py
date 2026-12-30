"""Train lightweight PM2.5 quantile models locally from a CSV/TSV export.

Adapted for small node-level datasets (device_lora.node_1):
- fields: created_at, temperature, humidity, co2, ch2o, tvoc, pm25, pm10
- drops switch (sw1..sw4) and adc (adc1..adc3) columns
- resamples irregular 5-30 minute intervals into a uniform grid
- splits non-contiguous gaps into segments to avoid leaking across gaps
- evaluates against a persistence baseline (pm25_lag_1)
- exports ONNX if possible, otherwise falls back to joblib
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import GradientBoostingRegressor
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score

try:
    from skl2onnx import to_onnx
    _HAS_SKL2ONNX = True
except Exception as _e:  # noqa: BLE001
    to_onnx = None
    _HAS_SKL2ONNX = False
    print(f"[warn] skl2onnx unavailable: {_e}. Will export joblib only.")

# ---- feature configuration -------------------------------------------------

LAGS = (1, 2, 3, 6, 12, 24, 36, 72)
MEANS = (3, 6, 12, 24, 72)
STDS = (6, 12, 24)
EXOG = ("pm10", "temperature", "humidity", "co2", "ch2o", "tvoc")
PM10_LAGS = (1, 6, 12, 24)
# Include pm25 itself so the residual model can use short-term momentum.
TREND_COLS = ("pm25", "pm10", "temperature", "humidity", "co2", "ch2o", "tvoc")
TREND_LAGS = (1, 3, 6, 12)
LOOKBACK = max(max(LAGS), max(MEANS), max(STDS))

NUMERIC_COLS = ("pm25",) + EXOG


def build_feature_list() -> list[str]:
    feats = [f"pm25_lag_{lag}" for lag in LAGS]
    feats += [f"pm25_mean_{w}" for w in MEANS]
    feats += [f"pm25_std_{w}" for w in STDS]
    feats += list(EXOG)
    feats += [f"pm10_lag_{lag}" for lag in PM10_LAGS]
    feats += [f"{col}_delta_{lag}" for col in TREND_COLS for lag in TREND_LAGS]
    feats += ["pm10_pm25_gap", "hour_sin", "hour_cos", "dow_sin", "dow_cos"]
    return feats


FEATURES = build_feature_list()


# ---- I/O helpers -----------------------------------------------------------

def resolve_input(path: Path) -> Path:
    path = Path(path)
    if path.is_file():
        return path
    if path.is_dir():
        candidates = sorted(
            p for p in path.iterdir()
            if p.suffix.lower() in {".csv", ".tsv", ".txt"}
        )
        if not candidates:
            raise FileNotFoundError(f"No CSV/TSV/TXT files under {path}")
        return candidates[-1]
    raise FileNotFoundError(f"Input not found: {path}")


def clean_outliers(frame: pd.DataFrame, z_threshold: float = 8.0) -> pd.DataFrame:
    """Mask physically implausible values and isolated robust-z-score spikes.

    Bounds are intentionally generous: they are meant to catch sensor
    glitches (negative values, saturated readings) rather than legitimate
    extremes.  Overly tight bounds silently destroy useful samples when a
    column occasionally exceeds the assumed range.
    """
    bounds = {
        "temperature": (-40, 85),
        "humidity": (0, 100),
        "pm25": (0, 1500),
        "pm10": (0, 2000),
        "co2": (250, 10000),
        "ch2o": (0, 100),
        "tvoc": (0, 2000),
    }
    cleaned = frame.copy()
    for col, (low, high) in bounds.items():
        if col not in cleaned.columns:
            continue
        cleaned.loc[(cleaned[col] < low) | (cleaned[col] > high), col] = np.nan
        # Keep preprocessing causal: validation/test rows must not influence
        # the outlier decision for an earlier row.
        median = cleaned[col].rolling(13, min_periods=5).median()
        mad = (cleaned[col] - median).abs().rolling(13, min_periods=5).median()
        robust_z = 0.6745 * (cleaned[col] - median) / mad.replace(0, np.nan)
        cleaned.loc[robust_z.abs() > z_threshold, col] = np.nan
    return cleaned


def load_local(path: Path,
               resample_rule: str,
               interp_limit: int,
               drop_before: str | None) -> pd.DataFrame:
    sep = "\t" if path.suffix.lower() in {".tsv", ".txt"} else ","
    frame = pd.read_csv(path, sep=sep, encoding="utf-8-sig")
    frame.columns = [str(c).strip().lstrip("\ufeff") for c in frame.columns]

    if "created_at" not in frame.columns or "pm25" not in frame.columns:
        raise ValueError(
            f"Required columns missing in {path}. Got: {list(frame.columns)}"
        )

    frame["created_at"] = pd.to_datetime(frame["created_at"], errors="coerce")
    frame = frame.dropna(subset=["created_at"]).sort_values("created_at")
    frame = frame.drop_duplicates(subset="created_at", keep="first")

    if drop_before:
        cutoff = pd.to_datetime(drop_before)
        before = len(frame)
        frame = frame[frame["created_at"] >= cutoff]
        print(f"drop-before {cutoff}: {before} -> {len(frame)} rows")

    present = [c for c in NUMERIC_COLS if c in frame.columns]
    missing = set(NUMERIC_COLS) - set(present)
    if missing:
        raise ValueError(f"Missing numeric columns: {missing}")
    frame[present] = frame[present].apply(pd.to_numeric, errors="coerce")

    frame = frame.set_index("created_at")[present]
    frame = frame.resample(resample_rule).mean()
    frame = clean_outliers(frame)

    # Interpolate only short telemetry jitter.  Long gaps stay NaN so they
    # become independent segments instead of bridging stale values.
    frame = frame.interpolate(limit=interp_limit, limit_direction="forward")

    # Do not fill long exogenous gaps with a full-dataset median: that hides
    # outages and lets future observations influence earlier training rows.
    frame = frame.dropna(subset=["pm25", *EXOG])

    if frame.empty:
        raise RuntimeError("No rows left after cleaning and resampling.")
    return frame


def split_contiguous(frame: pd.DataFrame,
                     step: pd.Timedelta,
                     max_horizon: int,
                     min_points: int) -> list[pd.DataFrame]:
    """Split a resampled frame at time gaps larger than 1.5 * step.

    Segments shorter than ``max(min_points, LOOKBACK + max_horizon + 3)`` are
    discarded: they cannot produce enough supervised rows and their local
    noise tends to dominate the training set.
    """
    if len(frame) == 0:
        return []
    diff = frame.index.to_series().diff()
    breaks = (diff > step * 1.5).cumsum()
    min_required = max(min_points, LOOKBACK + max_horizon + 3)
    segments: list[pd.DataFrame] = []
    for _, group in frame.groupby(breaks):
        if len(group) >= min_required:
            segments.append(group)
    return segments


# ---- feature construction --------------------------------------------------

def feature_rows(frame: pd.DataFrame,
                 max_horizon: int) -> tuple[pd.DataFrame, np.ndarray, np.ndarray]:
    rows: list[dict] = []
    labels: list[float] = []
    horizons: list[int] = []
    for index in range(LOOKBACK, len(frame) - max_horizon):
        # Only the last LOOKBACK points are needed for any lag/mean/std.
        history = frame.iloc[index - LOOKBACK + 1: index + 1]
        for horizon in range(1, max_horizon + 1):
            target_index = index + horizon
            future_time = frame.index[target_index]
            row: dict[str, float] = {
                "hour_sin": np.sin(2 * np.pi * future_time.hour / 24),
                "hour_cos": np.cos(2 * np.pi * future_time.hour / 24),
                "dow_sin": np.sin(2 * np.pi * future_time.dayofweek / 7),
                "dow_cos": np.cos(2 * np.pi * future_time.dayofweek / 7),
                "horizon": float(horizon),
            }
            for lag in LAGS:
                row[f"pm25_lag_{lag}"] = float(history.pm25.iloc[-lag])
            for w in MEANS:
                row[f"pm25_mean_{w}"] = float(history.pm25.iloc[-w:].mean())
            for w in STDS:
                row[f"pm25_std_{w}"] = float(history.pm25.iloc[-w:].std())
            for col in EXOG:
                row[col] = float(history[col].iloc[-1])
            for lag in PM10_LAGS:
                row[f"pm10_lag_{lag}"] = float(history.pm10.iloc[-lag])
            for col in TREND_COLS:
                current = history[col].iloc[-1]
                for lag in TREND_LAGS:
                    row[f"{col}_delta_{lag}"] = float(current - history[col].iloc[-lag])
            row["pm10_pm25_gap"] = float(history.pm10.iloc[-1] - history.pm25.iloc[-1])
            rows.append(row)
            labels.append(float(frame.pm25.iloc[target_index]))
            horizons.append(horizon)
    features = pd.DataFrame(rows, columns=FEATURES).fillna(0.0)
    return features, np.asarray(labels, dtype=np.float32), np.asarray(horizons)


# ---- export helpers --------------------------------------------------------

def _to_onnx_compat(model: GradientBoostingRegressor,
                    x_sample: np.ndarray,
                    target_opset: int = 17):
    """Export with a workaround for skl2onnx passing bools to ONNX INT lists.

    skl2onnx 1.18 writes Python booleans into TreeEnsemble attributes whose
    schema requires integers. ONNX 1.17 rejects those booleans at serialization
    time, so cast only boolean-valued attributes while converting.
    """
    import onnx.helper as onnx_helper

    original = onnx_helper.make_attribute

    def make_attribute(key, value, *args, **kwargs):
        if isinstance(value, (list, tuple)) and value and isinstance(
            value[0], (bool, np.bool_)
        ):
            value = [int(v) for v in value]
        elif isinstance(value, (bool, np.bool_)):
            value = int(value)
        return original(key, value, *args, **kwargs)

    onnx_helper.make_attribute = make_attribute
    try:
        return to_onnx(model, x_sample, target_opset=target_opset)
    finally:
        onnx_helper.make_attribute = original


def export_model(model: GradientBoostingRegressor,
                 x_sample: pd.DataFrame,
                 output_dir: Path,
                 name: str) -> str:
    """Export a single model. Returns 'onnx' or 'joblib'."""
    if _HAS_SKL2ONNX:
        try:
            onnx_model = _to_onnx_compat(
                model,
                x_sample.iloc[:1].astype(np.float32).to_numpy(),
                target_opset=17,
            )
            (output_dir / f"pm25_{name}.onnx").write_bytes(onnx_model.SerializeToString())
            return "onnx"
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] ONNX export failed for {name}: {exc}. Falling back to joblib.")
    joblib.dump(model, output_dir / f"pm25_{name}.joblib")
    return "joblib"


# ---- splitting helpers -----------------------------------------------------

def per_segment_split(segments: list[pd.DataFrame],
                      max_horizon: int,
                      min_samples: int = 50
                      ) -> tuple[list, list, list]:
    """Feature-engineer each segment, then split 70/15/15 *inside* the segment.

    Splitting inside each segment keeps train / validation / test rows drawn
    from the same distribution.  Concatenating everything first (the previous
    behaviour) mixed unrelated segments into each split, which caused the
    model to see a completely different regime at test time.
    """
    train_parts: list[tuple[pd.DataFrame, np.ndarray, np.ndarray]] = []
    valid_parts: list[tuple[pd.DataFrame, np.ndarray, np.ndarray]] = []
    test_parts: list[tuple[pd.DataFrame, np.ndarray, np.ndarray]] = []
    for seg in segments:
        f, y, h = feature_rows(seg, max_horizon)
        n = len(f)
        if n < min_samples:
            continue
        # feature_rows emits max_horizon consecutive rows for each history
        # anchor. Keep every horizon for an anchor in the same split.
        anchor_count = n // max_horizon
        usable = anchor_count * max_horizon
        f, y, h = f.iloc[:usable], y[:usable], h[:usable]
        train_end = int(anchor_count * 0.70) * max_horizon
        valid_end = int(anchor_count * 0.85) * max_horizon
        train_parts.append((f.iloc[:train_end], y[:train_end], h[:train_end]))
        valid_parts.append((f.iloc[train_end:valid_end],
                            y[train_end:valid_end],
                            h[train_end:valid_end]))
        test_parts.append((f.iloc[valid_end:], y[valid_end:], h[valid_end:]))
    return train_parts, valid_parts, test_parts


def concat_parts(parts):
    if not parts:
        return None, None, None
    return (pd.concat([p[0] for p in parts], ignore_index=True),
            np.concatenate([p[1] for p in parts]),
            np.concatenate([p[2] for p in parts]))


def choose_p50_params(x_train: pd.DataFrame,
                      y_train: np.ndarray,
                      train_baseline: np.ndarray,
                      x_valid: pd.DataFrame,
                      y_valid: np.ndarray,
                      valid_baseline: np.ndarray,
                      tune: bool) -> dict:
    """Choose a compact, validation-only candidate set for one horizon."""
    candidates = [
        {"loss": "huber", "alpha": 0.90, "n_estimators": 260,
         "max_depth": 2, "learning_rate": 0.035, "min_samples_leaf": 10},
        {"loss": "huber", "alpha": 0.90, "n_estimators": 360,
         "max_depth": 2, "learning_rate": 0.025, "min_samples_leaf": 16},
        {"loss": "quantile", "alpha": 0.50, "n_estimators": 300,
         "max_depth": 2, "learning_rate": 0.030, "min_samples_leaf": 12},
    ]
    if not tune or len(x_valid) < 100:
        return candidates[0]

    best_params = candidates[0]
    best_mae = float("inf")
    target = y_train - train_baseline
    for params in candidates:
        candidate = GradientBoostingRegressor(**params, random_state=42)
        candidate.fit(x_train, target)
        predicted = valid_baseline + candidate.predict(x_valid)
        score = mean_absolute_error(y_valid, predicted)
        if score < best_mae:
            best_mae = score
            best_params = params
    return best_params


def residual_blend_weight(y_true: np.ndarray,
                          baseline: np.ndarray,
                          model_prediction: np.ndarray) -> float:
    """Choose the [0, 1] blend weight on validation by minimizing MAE."""
    model_delta = model_prediction - baseline
    if float(np.dot(model_delta, model_delta)) < 1e-9:
        return 0.0
    grid = np.linspace(0.0, 1.0, 101)
    errors = [mean_absolute_error(y_true, baseline + weight * model_delta)
              for weight in grid]
    return float(grid[int(np.argmin(errors))])


# ---- main ------------------------------------------------------------------

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--device-id", default="node_1")
    parser.add_argument("--horizon", type=int, default=6)
    parser.add_argument("--resample", default="5min")
    parser.add_argument("--interp-limit", type=int, default=6)
    parser.add_argument("--drop-before", default=None)
    parser.add_argument("--model-dir", default="models")
    parser.add_argument("--min-rows", type=int, default=200,
                        help="Minimum total supervised rows to proceed.")
    parser.add_argument("--min-segment", type=int, default=288,
                        help="Minimum contiguous points per segment "
                             "(default 288 = ~1 day of 5-min data).")
    parser.add_argument("--no-tune", action="store_true",
                        help="Skip validation-based p50 hyperparameter selection.")
    args = parser.parse_args()

    path = resolve_input(args.input)
    print(f"Loading: {path}")
    frame = load_local(path, args.resample, args.interp_limit, args.drop_before)
    print(f"Rows: {len(frame)}  Range: {frame.index.min()} -> {frame.index.max()}")

    step = pd.Timedelta(args.resample)
    segments = split_contiguous(frame, step, args.horizon, args.min_segment)
    print(f"Contiguous segments (>= {args.min_segment} pts): "
          f"{[len(s) for s in segments]}")
    if not segments:
        raise RuntimeError(
            "No contiguous segment long enough for training. "
            "Lower --min-segment or collect more data."
        )

    train_parts, valid_parts, test_parts = per_segment_split(
        segments, args.horizon,
        min_samples=max(50, LOOKBACK + args.horizon + 3),
    )
    if not train_parts:
        raise RuntimeError("No usable segment for training.")

    x_train, y_train, h_train = concat_parts(train_parts)
    x_valid, y_valid, h_valid = concat_parts(valid_parts)
    x_test, y_test, h_test = concat_parts(test_parts)

    if x_valid is None or len(x_valid) == 0:
        # No segment had enough rows for its own validation split.
        # Carve a held-out slice out of the tail of train instead.
        n = len(x_train)
        cut = int(n * 0.85)
        x_train, x_valid = x_train.iloc[:cut], x_train.iloc[cut:]
        y_train, y_valid = y_train[:cut], y_train[cut:]
        h_train, h_valid = h_train[:cut], h_train[cut:]

    if x_test is None or len(x_test) == 0:
        x_test, y_test, h_test = x_valid, y_valid, h_valid

    print(f"Supervised rows: train={len(x_train)}  "
          f"valid={len(x_valid)}  test={len(x_test)}  "
          f"Features: {x_train.shape[1]}")

    total_rows = len(x_train) + len(x_valid) + len(x_test)
    if total_rows < args.min_rows:
        raise RuntimeError(
            f"Only {total_rows} supervised rows; need at least {args.min_rows}."
        )

    output_dir = Path(args.model_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    models: dict[str, dict[int, GradientBoostingRegressor]] = {
        "p10": {}, "p50": {}, "p90": {}
    }
    predictions = {
        "p10": np.empty(len(y_test), dtype=np.float32),
        "p50": np.empty(len(y_test), dtype=np.float32),
        "p90": np.empty(len(y_test), dtype=np.float32),
    }
    valid_predictions = {
        "p10": np.empty(len(y_valid), dtype=np.float32),
        "p50": np.empty(len(y_valid), dtype=np.float32),
        "p90": np.empty(len(y_valid), dtype=np.float32),
    }
    horizon_strategy: dict[str, str] = {}
    p50_params_by_horizon: dict[str, dict] = {}
    p50_blend_by_horizon: dict[str, float] = {}
    export_format = None
    for horizon in range(1, args.horizon + 1):
        train_mask = h_train == horizon
        valid_mask = h_valid == horizon
        test_mask = h_test == horizon
        if not np.any(train_mask) or not np.any(test_mask):
            continue
        x_train_h = x_train.loc[train_mask]
        x_valid_h = x_valid.loc[valid_mask]
        x_test_h = x_test.loc[test_mask]
        train_baseline = x_train_h["pm25_lag_1"].to_numpy()
        valid_baseline = x_valid_h["pm25_lag_1"].to_numpy()
        test_baseline = x_test_h["pm25_lag_1"].to_numpy()
        y_train_h = y_train[train_mask]
        y_valid_h = y_valid[valid_mask]
        p50_params = choose_p50_params(
            x_train_h, y_train_h, train_baseline,
            x_valid_h, y_valid_h, valid_baseline,
            tune=not args.no_tune,
        )
        p50_params_by_horizon[str(horizon)] = p50_params

        for name, alpha in {"p10": 0.10, "p50": 0.50, "p90": 0.90}.items():
            params = p50_params if name == "p50" else {
                "loss": "quantile", "alpha": alpha,
                "n_estimators": 300, "max_depth": 2,
                "learning_rate": 0.030, "min_samples_leaf": 12,
            }
            model = GradientBoostingRegressor(
                **params,
                random_state=42,
            )
            model.fit(x_train_h, y_train_h - train_baseline)
            models[name][horizon] = model
            valid_predictions[name][valid_mask] = (
                valid_baseline + model.predict(x_valid_h)
            )
            predictions[name][test_mask] = (
                test_baseline + model.predict(x_test_h)
            )
            fmt = export_model(model, x_train_h, output_dir,
                               f"{name}_h{horizon}")
            if export_format is None:
                export_format = fmt

        blend_weight = residual_blend_weight(
            y_valid_h, valid_baseline, valid_predictions["p50"][valid_mask]
        )
        p50_blend_by_horizon[str(horizon)] = blend_weight
        valid_predictions["p50"][valid_mask] = (
            valid_baseline
            + blend_weight * (valid_predictions["p50"][valid_mask] - valid_baseline)
        )
        predictions["p50"][test_mask] = (
            test_baseline
            + blend_weight * (predictions["p50"][test_mask] - test_baseline)
        )
        # Keep calibrated quantile intervals ordered around the blended median.
        predictions["p10"][test_mask] = np.minimum(
            predictions["p10"][test_mask], predictions["p50"][test_mask]
        )
        predictions["p90"][test_mask] = np.maximum(
            predictions["p90"][test_mask], predictions["p50"][test_mask]
        )
        model_valid_mae = mean_absolute_error(
            y_valid_h, valid_predictions["p50"][valid_mask]
        )
        baseline_valid_mae = mean_absolute_error(
            y_valid[valid_mask], valid_baseline
        )
        horizon_strategy[str(horizon)] = (
            "residual_model" if model_valid_mae < baseline_valid_mae
            else "persistence"
        )
        if horizon_strategy[str(horizon)] == "persistence":
            predictions["p50"][test_mask] = test_baseline

    residual = np.maximum(
        valid_predictions["p10"] - y_valid,
        y_valid - valid_predictions["p90"],
    )
    calibration = float(max(0.0, np.quantile(residual, 0.80)))

    baseline = x_test["pm25_lag_1"].to_numpy()
    by_horizon = {}
    for horizon in range(1, args.horizon + 1):
        mask = h_test == horizon
        if not np.any(mask):
            continue
        by_horizon[str(horizon)] = {
            "rows": int(mask.sum()),
            "mae": float(mean_absolute_error(y_test[mask], predictions["p50"][mask])),
            "rmse": float(mean_squared_error(y_test[mask], predictions["p50"][mask]) ** 0.5),
            "persistence_mae": float(mean_absolute_error(y_test[mask], baseline[mask])),
            "beats_persistence": bool(
                mean_absolute_error(y_test[mask], predictions["p50"][mask])
                < mean_absolute_error(y_test[mask], baseline[mask])
            ),
        }
    importance_values = np.mean(
        [model.feature_importances_ for model in models["p50"].values()],
        axis=0,
    )
    importance = dict(sorted(
        zip(FEATURES, importance_values),
        key=lambda item: item[1], reverse=True,
    ))

    metrics = {
        "mae": float(mean_absolute_error(y_test, predictions["p50"])),
        "rmse": float(mean_squared_error(y_test, predictions["p50"]) ** 0.5),
        "r2": float(r2_score(y_test, predictions["p50"])),
        "persistence_mae": float(mean_absolute_error(y_test, baseline)),
        "coverage": float(np.mean(
            (y_test >= predictions["p10"] - calibration)
            & (y_test <= predictions["p90"] + calibration)
        )),
        "calibration": calibration,
        "training_rows": int(total_rows),
        "device_id": args.device_id,
        "horizon": args.horizon,
        "resample": args.resample,
        "segments": [int(len(s)) for s in segments],
        "by_horizon": by_horizon,
        "feature_importance": importance,
        "horizon_strategy": horizon_strategy,
        "p50_params_by_horizon": p50_params_by_horizon,
        "p50_blend_by_horizon": p50_blend_by_horizon,
    }
    metrics["beats_persistence"] = bool(
        metrics["mae"] < metrics["persistence_mae"]
    )
    metrics["deployable"] = bool(
        metrics["beats_persistence"] and metrics["coverage"] >= 0.80
    )
    metrics["recommended_strategy"] = (
        "model" if metrics["deployable"] else "persistence"
    )

    metadata = {
        "format": export_format or "joblib",
        "model_layout": "one residual model per quantile and horizon",
        "prediction_transform": "prediction = pm25_lag_1 + model_output",
        "p50_blend": "p50 = baseline + weight * (model_prediction - baseline); weight minimizes validation MAE",
        "fallback_transform": "prediction = pm25_lag_1",
        "model_files": {
            name: [f"pm25_{name}_h{h}.{'onnx' if export_format == 'onnx' else 'joblib'}"
                   for h in range(1, args.horizon + 1)]
            for name in ("p10", "p50", "p90")
        },
        "features": FEATURES,
        "calibration": calibration,
        "max_horizon": args.horizon,
        "resample": args.resample,
        "exog": list(EXOG),
        "lags": list(LAGS),
        "means": list(MEANS),
        "stds": list(STDS),
        "metrics": metrics,
        "p50_params_by_horizon": p50_params_by_horizon,
        "p50_blend_by_horizon": p50_blend_by_horizon,
        "p50_blend_objective": "validation_mae",
        "deployable": metrics["deployable"],
        "recommended_strategy": metrics["recommended_strategy"],
    }
    (output_dir / "metadata.json").write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(json.dumps(metrics, ensure_ascii=False, indent=2))
    print(f"Export format: {metadata['format']}")

    if metrics["mae"] >= metrics["persistence_mae"]:
        print(
            "[WARN] Model MAE >= persistence baseline. "
            "The model is not adding value; do NOT deploy."
        )


if __name__ == "__main__":
    main()
