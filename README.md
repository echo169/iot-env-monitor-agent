# IoT 环境监测智能体

面向工地环境监测场景的端到端平台：通过 LoRa / NB-IoT 与 MQTT 接入设备数据，使用 Node.js + MySQL 完成采集、存储、告警、台账与可视化，再通过 MCP 与兼容 OpenAI API 的本地大模型提供自然语言数据查询和设备运维问答。

> 项目定位：**设备运维智能体 + 物联网环境监测平台**。当前版本覆盖 **1 个 4G LoRa 网关、7 个 LoRa 节点、1 个 NB-IoT 环境监测站**，并同时保留确定性取数与可选的模型自主 Tool Calling 两种智能体模式。

![运行总览](ui-preview/screenshots/dashboard.png)

## 智能体真实对话

![智能助手真实对话](ui-preview/screenshots/assistant.png)

真实对话示例：节点 1 当时已离线（最后更新在 63 天前），Agent 仍返回了最新状态和最近 3 条历史记录；回答中的数值、在线状态来自 MCP 工具，模型只负责组织语言，不依赖模型猜测数据。

## 项目亮点

- **端到端工程实现**：覆盖设备侧报文解析、MQTT 接入、MySQL 入库、告警规则、数据可视化、智能体和预测服务。
- **可靠的 Agent 工作流**：采用“意图识别 → 工具选择 → MCP 取数 → 模板或模型成句 → 输出校验 → 失败降级”，数值由数据库和工具生成。
- **两种工具调用模式**：默认由后端按意图确定性选择 MCP 工具；开启 `AGENT_TOOL_MODE=llm` 后，可让兼容接口的模型自主选择工具。
- **只读 MCP 工具集**：提供最新数据、最近 N 条、历史区间、全网概览、PM2.5 预测共 5 个只读工具。
- **以数据为约束的模型成句**：可选模型润色叠加数值一致性、在线状态一致性、有无数据一致性和语言校验，失败则回退模板答案。
- **模型可替换、模型不可用不影响数据问答**：支持本地 llama.cpp（Qwen2.5-0.5B）以及 DeepSeek、通义千问、GLM 等 OpenAI 兼容接口。
- **时区与在线状态安全处理**：在线判定、历史区间和最近更新时间由 MySQL 的 `NOW()` / `TIMESTAMPDIFF()` / `FROM_UNIXTIME()` 计算，避免 Node 与数据库时区差异造成的“假在线”。
- **完善的告警闭环**：支持阈值告警、离线告警、持续时间、去重、确认冷却、自动恢复、邮件汇总和频控。
- **可运营的设备台账**：建立站点、网关、设备三层结构，并记录安装位置、责任人、上报周期、保修信息和电池更换日期。

## 系统架构

```text
LoRa 节点 ─┐
           ├─ LoRa 网关 ─┐
LoRa 节点 ─┘              │
                          ├─ MQTT ─ mqtt_subscriber.js ─► MySQL
NB-IoT 监测站 ────────────┘

小程序 / Web 管理后台
        │
        ├─ 设备、历史、告警、台账接口
        │
        ▼
Express Agent / API Server (:3001)
        │
        ├─ 意图识别与确定性工具路由
        ├─ 可选：OpenAI-compatible Tool Calling
        └─ 数值 / 状态 / 可用性 / 语言校验
                 │
                 ├─ MCP Server (:3003, 127.0.0.1)
                 │     ├─ MySQL只读查询
                 │     └─ PM2.5预测服务
                 │
                 ├─ llama-server (:8081, OpenAI兼容接口)
                 │
                 └─ FastAPI预测服务 (:3002)
                       └─ ONNX Runtime + p10/p50/p90
```

项目强调“先保证取数和工具可信，再让模型负责表达”。MCP 服务只绑定回环地址，查询字段、设备、时间范围和预测请求均经过白名单校验，SQL 使用参数化占位符。

## 仓库结构

```text
iot-env-monitor-agent/
├── README.md                       # 项目总览、架构、运行方式与截图
├── .gitignore                      # 排除依赖、环境变量、密钥、构建产物和备份
├── iot-backend/                    # Node.js 后端、智能体、MCP、告警与 MQTT 入库
│   ├── README.md                   # 后端服务、配置、API 与本地运行
│   ├── agent-server.js             # Agent HTTP API、意图识别、校验、鉴权、告警与台账接口
│   ├── iot-mcp-server.mjs          # Streamable HTTP MCP，只读工具与参数校验
│   ├── mcp-client.js               # MCP 客户端：超时、重试、工具列表缓存
│   ├── mqtt_subscriber.js          # 订阅 DATA / DATA_lora，解析报文并写入 MySQL
│   ├── alert-engine.js             # 告警规则求值、去重、持续时间与自动恢复
│   ├── alert-scanner.js            # 常驻告警扫描进程
│   ├── alert-notify.js             # SMTP 配置、告警汇总、频控和收件人管理
│   ├── mysql.js                    # 定时拉取并入库的数据脚本
│   ├── getdata.js                  # 后端数据接口与定时任务入口
│   ├── scripts/                    # 密码哈希、MCP 验收、开发桩等脚本
│   ├── sql/                        # 告警、台账等 MySQL 建表与初始化脚本
│   └── .env.example                # 统一环境变量模板，不包含真实凭据
├── iot-prediction-service/         # FastAPI + ONNX Runtime 预测服务
│   ├── README.md                   # 推理 API、训练流程和模型支持范围
│   ├── app.py                      # 模型加载、特征构造、预测接口与健康检查
│   ├── train.py                    # 数据清洗、窗口特征、分位模型训练与 ONNX 导出
│   ├── models/                     # p10 / p50 / p90 ONNX 模型及元数据
│   ├── deploy/                     # Nginx 配置示例
│   ├── ecosystem.config.cjs        # PM2 部署配置示例
│   ├── requirements-service.txt    # 在线服务依赖
│   ├── requirements-train.txt      # 训练依赖
│   └── .env.example                # 数据库与模型目录配置模板
├── iot-web-admin/                  # PC Web 管理后台（原生 HTML/CSS/JavaScript）
│   ├── README.md                   # 页面功能、本地预览与 API 配置
│   ├── index.html                  # 页面结构与静态资源入口
│   ├── app.js                      # 路由、图表、设备、告警、预测、聊天交互
│   ├── styles.css                  # 管理后台样式
│   └── server.js                   # 本地静态资源预览服务
├── APP/                            # 微信小程序及云函数
│   ├── README.md                   # 页面、数据访问方式与微信开发说明
│   ├── project.config.json         # 微信开发者工具项目配置（AppID 为占位符）
│   ├── miniprogram/                # 小程序页面、组件和界面资源
│   └── cloudfunctions/             # 最新数据、入库和示例云函数
└── ui-preview/                     # 本地 UI 预览与截图
    ├── README.md                   # 预览服务与截图说明
    ├── preview-server.cjs          # 无数据库的界面预览服务
    └── screenshots/                # 管理后台与智能助手真实对话截图
```

## 核心模块

### 1. 数据采集与存储

`mqtt_subscriber.js` 订阅 `DATA` 和 `DATA_lora`：

- `DATA`：解析环境监测站报文，包括温度、湿度、噪声、PM2.5、PM10、气压、风速和风向。
- `DATA_lora`：解析 LoRa 节点报文，包括温湿度、CO2、甲醛、TVOC、PM2.5、PM10 和电压。
- 解析后的字段使用参数化 SQL 写入 `device_dust` 或 `device_lora`。

项目中修复过数据治理问题，包括 CH2O / TVOC 单位换算、温湿度字段错位，以及由 Node / MySQL 时区差异导致的在线误判。

### 2. 环境监测智能体

智能体入口是 `POST /api/agent/chat`。

1. 解析用户意图：最新数据、最近 N 条、历史区间、全网概览或预测。
2. 识别设备：环境监测站、`node_1` ~ `node_7`。
3. 调用对应 MCP 工具。
4. 使用模板或可选模型把工具数据组织成简洁中文。
5. 校验数值、在线状态、有无数据和语言；失败后回退确定性模板答案。

默认采用确定性工具路由，适合“数值和状态不能编造”的运维场景。开启模型自主 Tool Calling 后，模型最多执行 3轮工具调用，但最终答案仍会经过事实一致性校验。

典型可回答问题：

- “节点 3 当前 PM2.5 是多少？”
- “全网现在有哪些节点在线？”
- “扬尘监测站最近 5 条数据。”
- “昨天节点 1 的数据趋势如何？”
- “预测节点 2 未来一小时的 PM2.5。”

典型确定性与校验流程：

```text
用户：“节点3现在怎么样？”
          │
          ▼
意图识别：latest + device=node_3
          │
          ▼
MCP：get_latest_data(node_3)
          │
          ▼
工具返回：found=true, online=true, PM2.5=... μg/m³
          │
          ▼
模板/模型成句：只引用工具返回值
          │
          ▼
输出校验：数值、状态、有无数据、语言
          │
          ▼
中文回答：节点3在线，当前PM2.5为工具实测值
```

### 3. MCP 只读工具

| 工具 | 参数 | 功能 |
|---|---|---|
| `get_latest_data` | `device_id` | 返回指定设备最新一条记录及在线状态 |
| `get_recent_records` | `device_id`, `limit` | 不设时间窗口，取设备最近 N 条记录 |
| `get_history_data` | `device_id`, `start_time`, `end_time`, `limit` | 按区间查询，并返回统计摘要和最后一次记录 |
| `get_network_overview` | 无 | 汇总环境监测站和 7 个 LoRa 节点的在线状态 |
| `get_prediction` | `device_id`, `steps` | 调用预测服务，返回未来 PM2.5 分位区间 |

安全边界：

- MCP 仅监听 `127.0.0.1:3003`。
- 不使用 `SELECT *`，只查询明确的字段白名单。
- 历史区间最长 31 天，最近记录最多 50 条，历史查询最多 500 条。
- 设备 ID、字段、表名和预测端点均受限制或来自环境变量。
- 客户端超时 5 秒，失败重试一次，并缓存工具列表 60 秒。

### 4. PM2.5 分位预测

预测服务基于 FastAPI、pandas、ONNX Runtime 与三组分位回归模型：

- `p10`：下分位预测。
- `p50`：中位预测。
- `p90`：上分位预测。

训练脚本支持：

- CSV / TSV 数据导入。
- 不规则采样重采样为统一时间网格。
- 异常值与物理边界清洗。
- 按时间断点切分连续区间，避免跨长间隔泄漏。
- 滞后特征、滑动统计、外生环境变量和时间周期特征。
- 与 `pm25_lag_1` 持久化基线对比。
- 优先导出 ONNX；缺少导出环境时可回退 joblib。

请求 schema 接受 1～24 步，但服务端也会检查模型元数据中的 `max_horizon`。**仓库当前模型文件仅包含 h1 且 metadata 声明 `max_horizon=1`，因此当前部署包实际只支持 1 步预测**；需要多步预测时，需重新训练并部署对应的各步模型文件。详见[预测服务文档](iot-prediction-service/README.md)。

### 5. 告警与通知

告警模块包含规则、告警、通知渠道和通知记录：

- 阈值告警：温度、湿度、CO2、甲醛、TVOC、PM2.5、PM10 等指标。
- 离线告警：设备超过设定时长未上报。
- 持续时间：异常需要持续指定秒数才触发，过滤瞬时抖动。
- 去重：同一规则和设备只保留一条未恢复告警。
- 确认冷却：确认后短时间内不重复创建同一告警。
- 自动恢复：条件不再满足时自动关闭告警并释放去重键。
- 邮件通知：汇总未通知告警、每日频控、发送间隔和最短告警持续时间。

默认扫描间隔为 60 秒，常驻进程独立于 Agent 服务运行。

### 6. 设备台账

台账采用三层关系：

```text
站点 sites
  └── 网关 gateways
        └── LoRa设备 devices
  └── NB-IoT环境监测站 devices（gateway_id = NULL）
```

台账记录设备名称、通讯方式、所属站点/网关、安装位置、责任人、上报周期、保修日期、电池更换日期和备注。管理员可在设备管理页面查看和编辑设备信息。

### 7. Web 管理后台

原生前端实现运行总览、设备管理、历史分析、告警中心、趋势预测、智能助手和系统设置：

- 运行总览：展示在线设备、待处理告警和关键环境指标。
- 设备管理：实时状态、设备详情、台账编辑。
- 历史分析：按设备和日期查询，并支持 CSV 导出。
- 告警中心：筛选、确认、手动恢复、邮件通知和即时扫描。
- 趋势预测：选择节点和未来步数，查看 PM2.5 中位线与分位区间。
- 智能助手：可逐字展示模型或模板回答，并保留最近上下文卡片。
- 系统设置：主题、刷新频率、接口地址和告警参数。

### 8. 微信小程序

`APP/miniprogram` 提供移动端环境信息查看入口，`APP/cloudfunctions` 包含获取最新传感器数据、入库和云函数示例。小程序适合现场人员快速查看设备状态和环境数据。

## 关键页面截图

> 智能助手的真实对话截图见上方「智能体真实对话」；更多预览方式见 [ui-preview/README.md](ui-preview/README.md)。

### PM2.5 趋势预测

![PM2.5趋势预测](ui-preview/screenshots/prediction.png)

预测页面展示历史曲线、未来中位预测、p10/p90 区间和告警阈值。

### 告警中心

![告警中心](ui-preview/screenshots/alerts.png)

告警中心支持按状态、级别和设备筛选，并可确认处理、手动恢复及配置邮件通知。

### 设备管理与历史分析

| 设备管理 | 历史分析 |
|---|---|
| ![设备管理](ui-preview/screenshots/devices.png) | ![历史分析](ui-preview/screenshots/history.png) |

## 可靠性与安全设计

| 问题 | 处理方式 |
|---|---|
| 模型编造数值 | 数据类问题默认走工具取数与模板成句；模型润色时逐一校验数字是否来自工具数据 |
| 模型说反在线状态 | 根据工具的 `online` 字段校验“在线 / 离线”措辞 |
| 查到数据却回答没有数据 | 单独校验 `found/count` 与回答中的“没有数据”语义 |
| 模型跑飞或复读 | 限制回答长度、检测英文和异常重复 |
| MCP 或模型超时 | MCP 5 秒超时并重试一次；模型不可用时回退模板或失败说明 |
| 时区导致假在线 | 在线阈值和区间查询都在 MySQL 中完成 |
| SQL 注入或越权查询 | 设备、字段、表名和区间由白名单约束，参数使用占位符 |
| MCP / LLM 暴露公网 | MCP 与 llama-server 仅监听回环地址，由同机 Agent 或 Nginx 提供受控入口 |
| 后台接口未授权访问 | 管理接口使用 HMAC 签名 token、密码哈希和登录失败限制 |

## 技术栈

| 分层 | 技术 |
|---|---|
| 数据采集 | MQTT、LoRa、NB-IoT、Node.js |
| 后端服务 | Express 5、axios、mysql2、Zod、node-cron |
| 智能体协议 | MCP 1.x、Streamable HTTP、Tool / Function Calling |
| 大模型接口 | OpenAI-compatible API、本地 llama.cpp、Qwen2.5-0.5B |
| 数据库 | MySQL |
| 预测服务 | Python、FastAPI、pandas、scikit-learn、ONNX Runtime |
| 管理后台 | HTML、CSS、原生 JavaScript |
| 移动端 | 微信小程序、云函数 |
| 部署 | Ubuntu、Nginx、systemd / PM2、npm ci |

## 本地运行

仓库中的真实地址、账号、密码和密钥均不应提交。请复制 `.env.example` 为 `.env`，并按部署环境填写。

### 后端与 MCP

```bash
cd iot-backend
npm ci

cp .env.example .env
# 填写 MySQL、MQTT、LLM 和预测服务配置

npm run mqtt
npm run mcp
npm run agent
npm run scan
```

主要本地端口：

| 服务 | 默认地址 |
|---|---|
| 数据与 Agent API | `http://127.0.0.1:3001` |
| MCP | `http://127.0.0.1:3003/mcp` |
| 预测服务 | `http://127.0.0.1:3002` |
| llama-server | `http://127.0.0.1:8081` |
| Web 管理后台预览 | `http://127.0.0.1:4173` |

启动 Web 管理后台：

```bash
cd iot-web-admin
node server.js
```

无数据库 UI 预览：

```bash
# 在仓库根目录执行；接口使用固定桩数据
node ui-preview/preview-server.cjs
# 打开 http://127.0.0.1:4174/
```

### 预测服务

```bash
cd iot-prediction-service
python -m venv .venv
source .venv/bin/activate
pip install -r requirements-service.txt

cp .env.example .env
# 填写 MySQL 信息和可选的 MODEL_DIR / MAX_HORIZON

uvicorn app:app --host 127.0.0.1 --port 3002
```

健康检查：

```bash
curl http://127.0.0.1:3002/api/prediction/health
```

各子目录的 README 提供更详细的配置与运行说明：

- [后端与 Agent 服务](iot-backend/README.md)
- [PM2.5 预测服务](iot-prediction-service/README.md)
- [Web 管理后台](iot-web-admin/README.md)
- [微信小程序及云函数](APP/README.md)
- [本地 UI 预览与截图](ui-preview/README.md)

## 验收与排障

MCP 工具可用性：

```bash
cd iot-backend
node scripts/test-mcp.mjs
```

智能体健康检查：

```bash
curl http://127.0.0.1:3001/health
```

智能体对话：

```bash
curl -X POST http://127.0.0.1:3001/api/agent/chat \
  -H 'Content-Type: application/json' \
  -d '{"userInput":"节点1现在的温度和PM2.5是多少"}'
```

如果数据类问题仍能正常回答，说明大模型不可用时仍可由确定性模板降级；如果 MCP、MySQL 或预测接口异常，应优先检查环境变量、回环端口、数据库连接和对应 systemd / PM2 服务日志。
