# PM2.5 预测服务

基于 FastAPI、pandas 和 ONNX Runtime 的 CPU 推理服务。服务从 MySQL 读取 LoRa 节点历史监测数据，构造时序特征，并使用 p10 / p50 / p90 模型预测未来 PM2.5。训练脚本使用 scikit-learn 训练残差模型并导出 ONNX 文件。

## 目录结构

```text
iot-prediction-service/
├── app.py                         # FastAPI 服务、MySQL 查询与 ONNX 推理
├── train.py                       # 数据清理、训练、评估与模型导出
├── models/
│   ├── metadata.json              # 特征定义、训练指标、最大预测步数和校准配置
│   ├── pm25_p10_h1.onnx           # 下分位模型
│   ├── pm25_p50_h1.onnx           # 中位模型
│   └── pm25_p90_h1.onnx           # 上分位模型
├── requirements-service.txt       # 在线服务依赖
├── requirements-train.txt         # 训练与 ONNX 导出依赖
├── .env.example                   # 服务环境变量
├── deploy/nginx-prediction.conf   # Nginx 反向代理配置示例
└── ecosystem.config.cjs           # PM2 配置示例
```

## HTTP API

### 健康检查

```http
GET /api/prediction/health
```

响应包含服务状态、模型加载状态和训练评估指标。

### PM2.5 预测

```http
POST /api/prediction/pm25
Content-Type: application/json

{
  "deviceId": "node_1",
  "steps": 1
}
```

成功结果包括设备 ID、指标、单位、逐步时间戳、p50 预测值、上下界和模型评估信息。`deviceId` 仅支持 `node_1` 至 `node_7`；当前 `steps` 字段 schema 范围是 1～24，但服务还会依据加载的 `metadata.json` 中 `max_horizon` 限制请求。

### 当前模型包的预测范围

仓库中当前提交的 ONNX 文件命名为 `*_h1.onnx`，`models/metadata.json` 声明 `max_horizon: 1`。因此**当前模型包只支持一个预测步**。`app.py` 虽允许请求体填写 1～24，但 `steps` 大于模型元数据的上限会返回 HTTP 422。若需多个未来时间步，须用相应 `--horizon` 重新训练，确认每个步长的三个分位模型均生成且元数据同步后，再部署完整模型包。

每步间隔由元数据 `resample` 决定；当前值为 `5min`。预测服务不会仅因请求参数上限为 24，就自动生成多步模型。

## 推理流程

1. 应用启动时读取 `MODEL_DIR/metadata.json`，按 `max_horizon` 加载各预测步的 p10、p50、p90 ONNX 模型。
2. 校验节点 ID，并从 `device_lora` 查询最近记录。
3. 需要至少 `metadata.lags` 中最大滞后数量的有效数据；当前元数据最大滞后为 72 条。
4. 按元数据构造 PM2.5 / PM10 滞后值、滑动均值与标准差、污染物/气象变量及变化量、时间周期特征。
5. ONNX 模型预测相对 `pm25_lag_1` 基线的残差；p50 按验证集得到的 blend 权重融合。
6. 结合校准值形成不低于 0 的下界和上界，并返回结果。

如果节点不支持、记录不足、最近数据间隔过大或模型尚未加载，接口会返回对应 4xx/5xx 错误。

## 训练流程

训练输入为本地 CSV、TSV 或 TXT 文件，应至少包含 `created_at`、`pm25` 和训练特征依赖的数值列。当前训练脚本要求 PM2.5、PM10、温湿度、CO2、甲醛和 TVOC 字段。

```bash
cd iot-prediction-service
python -m venv .venv
source .venv/bin/activate
pip install -r requirements-train.txt

python train.py \
  --input /path/to/node_1.csv \
  --device-id node_1 \
  --horizon 6 \
  --resample 5min \
  --model-dir models
```

常用参数：

| 参数 | 默认值 | 说明 |
|---|---:|---|
| `--input` | 必填 | CSV / TSV / TXT 文件，或含数据文件的目录 |
| `--device-id` | `node_1` | 记录训练设备标识 |
| `--horizon` | `6` | 训练的未来步数 |
| `--resample` | `5min` | 重采样频率 |
| `--interp-limit` | `6` | 允许插值的连续缺失点数 |
| `--drop-before` | 无 | 忽略指定时间前的数据 |
| `--model-dir` | `models` | ONNX / metadata 输出目录 |
| `--min-rows` | `200` | 最少监督样本数 |
| `--min-segment` | `288` | 连续区间最少点数 |
| `--no-tune` | 关闭 | 跳过 p50 参数验证集选择 |

训练脚本清理超出宽松物理范围的观测值、重采样不规则数据、在长时间断点处分割序列，并在每个连续区间内按时间顺序划分训练 / 验证 / 测试数据。p50 使用验证集选择参数和基线融合权重；p10 / p90 用于构造区间。脚本报告 MAE、RMSE、R²、覆盖率和持久化基线表现。

训练命令会写入输出目录中的模型文件和 `metadata.json`。不要直接覆盖正在运行的模型目录；建议在独立目录训练，检查评估结果和文件清单后，再原子替换部署目录并重启服务。当前 API 的文件命名约定为 `pm25_{p10|p50|p90}_h{step}.onnx`。

## 本地运行

需要 Python 3、可连接 MySQL 的账号和可用的 LoRa 节点历史数据。

```bash
cd iot-prediction-service
python -m venv .venv
source .venv/bin/activate
pip install -r requirements-service.txt

cp .env.example .env
# 编辑 .env 中的 MySQL 连接和模型目录
uvicorn app:app --host 127.0.0.1 --port 3002
```

服务环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MYSQL_HOST` | `127.0.0.1` | MySQL 地址 |
| `MYSQL_PORT` | `3306` | MySQL 端口 |
| `MYSQL_USER` | 无 | 数据库用户，必填 |
| `MYSQL_PASS` | 无 | 数据库密码，必填 |
| `MYSQL_DB` | 无 | 数据库名称，必填 |
| `PREDICTION_PORT` | `3002` | 示例部署配置端口；本地 Uvicorn 命令端口由 `--port` 指定 |
| `MODEL_DIR` | `./models` | 模型文件与元数据目录 |
| `MAX_HORIZON` | `24` | 环境变量示例；运行时实际请求上限以 `metadata.json` 的 `max_horizon` 为准 |

在仓库目录下运行时，可直接复制 `.env.example`。数据库连接信息不要提交到仓库。

## 部署

仓库提供 PM2 和 Nginx 配置示例：

- `ecosystem.config.cjs` 将 Uvicorn 绑定到 `127.0.0.1:3002`，设置单 worker 和内存重启阈值。
- `deploy/nginx-prediction.conf` 可用于由 Nginx 转发预测 API。
- 调整 PM2 配置中的工作目录，使其匹配服务器上的部署路径。

预测服务应只暴露给后端 Agent 或可信反向代理，不建议直接对公网开放。需要与主项目联动时，在后端 `.env` 中将 `PREDICTION_URL` 指向该服务地址。

## 故障排查

- `modelLoaded=false`：检查 `MODEL_DIR`、`metadata.json` 和对应的三个分位模型是否齐全。
- HTTP 422，提示模型最大步数：请求步数大于 `metadata.json` 的 `max_horizon`；当前仓库模型包上限为 1。
- HTTP 422，提示数据不足：该节点记录数量未达到最大滞后步数。
- HTTP 422，提示数据间隔过大：最近历史无法构造所需特征，请检查采集连续性。
- 数据库异常：检查 `.env`、MySQL 可达性、用户权限以及 `device_lora` 表字段。
- 进程启动时模型加载失败：检查部署目录下模型文件与元数据是否来自同一次训练产物。

## 相关文档

- [根项目说明](../README.md)
- [后端与 Agent 服务](../iot-backend/README.md)
- [预测部署配置](./deploy/nginx-prediction.conf)
- [本地 UI 预览与截图](../ui-preview/README.md)
