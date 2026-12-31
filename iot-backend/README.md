# IoT Backend

Node.js 后端服务为环境监测平台提供设备数据 API、MQTT 数据采集与控制、MCP 工具服务、智能体对话、告警和设备台账接口。服务连接 MySQL，并可按需调用 OpenAI 兼容的大模型接口和 PM2.5 预测服务。

## 组成

| 文件 | 作用 |
|---|---|
| `getdata.js` | Express 数据 API：最新/历史查询与设备控制；历史查询直接访问 MySQL |
| `agent-server.js` | Agent API、意图路由、MCP 调用、可选 LLM 成句、输出校验、鉴权、告警和台账管理 |
| `iot-mcp-server.mjs` | MCP Streamable HTTP 服务，向 Agent 暴露只读数据工具 |
| `mcp-client.js` | MCP 客户端，复用连接、超时、失败重试和工具列表缓存 |
| `mqtt_subscriber.js` | 订阅 MQTT 设备主题，解析扬尘站与 LoRa 节点消息并写入 MySQL |
| `alert-engine.js` | 规则求值、持续时间判定、告警去重、确认冷却和自动恢复 |
| `alert-scanner.js` | 独立常驻扫描进程，定时运行告警引擎并尝试发送汇总邮件 |
| `alert-notify.js` | SMTP 邮件汇总、通知渠道与发送频率控制 |
| `mysql.js` | 定时从设备 API 拉取数据并写库的旧式采集入口 |
| `sql/alerts.sql` | 告警规则、告警和通知相关表及默认规则 |
| `sql/ledger.sql` | 站点、网关、设备台账表和初始拓扑 |
| `scripts/` | MCP 验收、开发桩和密码哈希辅助脚本 |
| `.env.example` | MySQL、MQTT、MCP、LLM、预测、告警及邮件环境变量示例 |

## 服务拓扑

```text
MQTT broker ── mqtt_subscriber.js ──┐
                                    ├── MySQL
Device REST API ── getdata.js ──────┘
                                        ▲
                                        │
Web / Mini Program ── agent-server.js ──┼── iot-mcp-server.mjs
                             │          │       ├── MySQL只读查询
                             │          │       └── Prediction API
                             │          └── 可选 OpenAI-compatible LLM
                             │
                             └── 告警 / 台账 / 管理 API

alert-scanner.js ── alert-engine.js ── MySQL / SMTP
```

## API 功能

### 设备数据与控制

`getdata.js` 提供设备最新数据、历史数据和控制接口：

- `GET /api/device/latest?deviceId=...`
- `GET /api/device/history?deviceId=...&startTime=...&endTime=...`
- `POST /api/device/control`，当前支持 `set_interval` 命令

### Agent 服务

`agent-server.js` 提供：

- `GET /health`
- `POST /api/agent/chat`
- 设备最新数据、历史数据、健康状态和网关概况查询
- 管理员登录与 token 校验
- 告警列表、统计、确认、恢复、扫描、规则管理和邮件通知配置
- 站点 / 网关 / 设备台账查询与设备信息更新

管理端接口以 bearer token 保护；设备读取和聊天入口按照各自路由配置执行。部署时应通过反向代理和网络策略限制服务访问范围。

## 智能体数据流

数据问题默认走确定性流程：

```text
用户问题
  → 意图识别（最新 / 历史 / 最近N条 / 概览 / 预测）
  → 设备与参数校验
  → MCP 只读工具查询
  → 模板组织回答
  → 可选 LLM 润色及一致性校验
  → 返回答案；异常时使用模板或错误响应
```

MCP 提供五个工具：

| 工具 | 用途 |
|---|---|
| `get_latest_data` | 查询指定设备最新值与在线状态 |
| `get_recent_records` | 查询最近 N 条，不限制时间窗口 |
| `get_history_data` | 查询时间区间及汇总统计 |
| `get_network_overview` | 汇总监测站和 LoRa 节点状态 |
| `get_prediction` | 调用预测服务获取 PM2.5 预测结果 |

默认 `AGENT_TOOL_MODE=auto`，由服务端确定选择工具；设置为 `llm` 才启用模型自主 Tool Calling。`AGENT_MODEL_PHRASING=1` 才会调用模型润色；默认关闭以减少小模型输出错误。模型输出启用数值、状态、有无数据和语言一致性检查，失败时回退模板答案。

## 配置

从当前目录启动时使用 `.env`：

```bash
cp .env.example .env
chmod 600 .env
```

按需配置：

- **MySQL**：`MYSQL_HOST`、`MYSQL_PORT`、`MYSQL_USER`、`MYSQL_PASS`、`MYSQL_DB`。
- **MQTT**：`MQTT_BROKER`、`MQTT_USER`、`MQTT_PASS`。
- **服务绑定**：`PORT`、`AGENT_PORT`、`AGENT_HOST`、`MCP_HOST`、`MCP_PORT`。
- **MCP 客户端**：`MCP_URL`、`MCP_TIMEOUT_MS`。
- **模型接口**：`LOCAL_LLM_URL`、`LOCAL_LLM_MODEL`、`LOCAL_LLM_API_KEY`、`LOCAL_LLM_TIMEOUT_MS`。
- **智能体模式**：`AGENT_TOOL_MODE`、`AGENT_MODEL_PHRASING`。
- **预测服务**：`PREDICTION_URL`。
- **告警邮件**：`SMTP_*`、`ALERT_EMAIL_*`。
- **管理认证**：`ADMIN_USER`、`ADMIN_PASSWORD_HASH`、`ADMIN_TOKEN_SECRET`。

不要提交实际 `.env`、密码、SMTP 凭据、token 或 API Key。示例中的值不是可用凭据。

## 安装和运行

需要 Node.js（部署说明建议 Node 20/22 LTS）、可访问的 MySQL 和 MQTT Broker。

```bash
cd iot-backend
npm ci
cp .env.example .env
# 编辑 .env 并填入本地服务配置
```

根据部署需求分别运行服务：

```bash
npm start       # getdata.js，默认 HTTP 端口 3000
npm run agent   # Agent API，默认端口 3001
npm run mcp     # MCP 服务，默认端口 3003
npm run mqtt    # MQTT 订阅及入库
npm run scan    # 告警扫描器
```

这些进程是独立入口，生产环境建议分别由 systemd 或 PM2 管理。Agent 的 MCP 调用需要 MCP 服务先启动；Nginx 与 systemd 示例不在本仓库展开，可按实际部署环境配置反向代理和进程守护。

## 数据库准备

服务依赖已经创建并填充设备数据的 `device_dust` 与 `device_lora` 表。该目录的 SQL 文件用于附加功能，不代替设备基础表的初始化：

```bash
mysql -u "$MYSQL_USER" -p "$MYSQL_DB" < sql/alerts.sql
mysql -u "$MYSQL_USER" -p "$MYSQL_DB" < sql/ledger.sql
```

`alerts.sql` 创建规则、告警和通知表并补充默认阈值规则；`ledger.sql` 创建站点、网关、设备台账并按当前设备 ID 补充初始记录。执行前请确认连接到目标数据库，并按实际站点拓扑检查初始化信息。

## 检查与开发脚本

检查 MCP 服务能否列出工具并读取 `node_1` 最新数据：

```bash
cd iot-backend
node scripts/test-mcp.mjs
```

脚本需要可用的 MCP 服务、SDK 依赖和数据库数据。`scripts/dev-fake-mcp.mjs`、`scripts/dev-fake-llm.mjs` 是仅供本地联调的模拟服务，不应部署到生产环境。当前 `npm test` 仍是未实现的占位脚本。

## 安全与运维约束

- MCP 服务默认只监听 `127.0.0.1`；LLM 服务也建议只绑定本机回环地址。
- MCP 工具是只读用途；设备、字段、查询长度和时间范围经过约束，SQL 值使用参数化查询。
- 管理员密码使用哈希，管理接口通过签名 token 认证；首次部署需按 `.env.example` 配置，并用 `scripts/hash-password.js` 生成密码哈希。
- 在线状态和告警时间计算应使用数据库时间，避免 Node 与 MySQL 系统时区不一致。
- 不要将开发桩服务、敏感环境变量和生产日志中的凭据暴露到公网或提交到版本库。

## 相关文档

- [根项目说明](../README.md)
- [预测服务说明](../iot-prediction-service/README.md)
- [小程序说明](../APP/README.md)
- [Web 管理后台说明](../iot-web-admin/README.md)
- [本地 UI 预览与截图](../ui-preview/README.md)
