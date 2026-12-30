# 智能体接入 MCP（只读工具）—— 部署与验收

> 本文件只描述「怎么部署、怎么验、怎么排障」。代码已在仓库里改完，服务器操作由你执行。

## 1. 本次改动清单

| 文件 | 说明 |
|---|---|
| `iot-backend/iot-mcp-server.mjs` | 只读 MCP 服务，Streamable HTTP，stateless，仅绑 127.0.0.1:3003，**5 个工具** |
| `iot-backend/mcp-client.js` | MCP 客户端封装（单例连接、5s 超时、失败重试一次、工具列表缓存 60s） |
| `iot-backend/agent-server.js` | `/api/agent/chat` 改为「确定性取数 + 模板成句 + 可选模型润色」，移除豆包依赖 |
| `iot-backend/package.json` | `@modelcontextprotocol/sdk` 下限提到 `^1.32.2` |
| `iot-backend/scripts/test-mcp.mjs` | 验收脚本：连 MCP、打印 tools/list、调用一次 `get_latest_data` |
| `iot-backend/scripts/dev-fake-*.mjs` | **仅本地调试**，假 MCP / 假模型，不要部署 |
| `iot-backend/.env.example` | 环境变量样例（无真实口令） |
| `.gitignore` | 排除 `node_modules`、`.env`、`env.txt`、`*.bak` |

## 2. 架构

```
小程序/网页
   └─> agent-server.js :3001  (/api/agent/chat)
          ├─> llama-server 127.0.0.1:8081  (OpenAI /v1/chat/completions)
          └─> iot-mcp-server 127.0.0.1:3003/mcp  (只读)
                 ├─> MySQL iot_data (device_dust / device_lora)
                 └─> prediction 127.0.0.1:3002
```

五个只读工具：

| 工具 | 参数 | 说明 |
|---|---|---|
| `get_latest_data` | `device_id`（`dust` 或 `node_1`~`node_7`） | 最新一条记录 + 在线判断（默认 30 分钟） |
| `get_recent_records` | `device_id`、`limit?`≤50 | **不限定时间**，取最近 N 条——「最后 3 条数据」用这个 |
| `get_history_data` | `device_id`、`start_time?`、`end_time?`、`limit?` | 按时间区间查，默认近 24h、12 条，上限 500 条，区间 ≤31 天，附 min/max/avg |
| `get_network_overview` | 无 | Dust + 7 节点状态，`onlineNodes`/`offlineNodes`/`missingDevices` 清单 |
| `get_prediction` | `device_id`（`node_1`~`node_7`）、`steps?`≤24 | 透传预测服务 PM2.5 结果 |

> **为什么单独要 `get_recent_records`**：数据一旦停更，「最近 24 小时」必然为空，
> 问「最后 3 条」就会得到「没有数据」。这个工具不带时间窗口，有多旧给多旧，并在
> 空结果时返回 `last_record_at` / `last_record_age_seconds`，回答能说成
> 「查询范围内没有记录；最后一次上报是 10-29 18:30（14 天前）」。

安全约束：只读、只绑 127.0.0.1、设备/字段/区间/端口全部白名单、SQL 只用占位符、
预测 URL 来自环境变量，不接受模型提供的 SQL 或 URL。

### 2.1 回答为什么不会再照搬示例

旧版把「示例回答」（含 24.5°C、520ppm 等具体数字）写进系统提示词，0.5B 会直接复读；
加上 `-c 1024` 时提示词本身已逼近窗口上限，于是「有时准、有时不准」。现在改成三层防护：

1. **提示词不再含任何示例数值**（993 字符 → 351 字符）；
2. **数据类问题走确定性路径**：后端按意图调 MCP 拿真实数据，再用模板成句，模型只做可选润色；
3. **一致性校验**：润色结果里的数字必须来自工具返回，状态词不能与数据矛盾，查到数据不能说没有，
   且不接受整段英文。

相关开关（`.env`）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_TOOL_MODE` | `auto` | `auto`=后端确定性选工具；`llm`=模型自己挑工具（微调稳定后再开） |
| `AGENT_MODEL_PHRASING` | **`0`（关闭）** | `1` 才让模型润色成句；0.5B 下建议保持关闭 |
| `ONLINE_MINUTES` | `30` | 在线判定阈值，建议取上报周期的 3～4 倍 |

**为什么润色默认关闭**：0.5B 会说出与实测数据矛盾的话，而单纯数字校验拦不住。
`AGENT_MODEL_PHRASING=1` 时叠加四道检查：

| 检查 | 拦下的错误 | 日志关键字 |
|---|---|---|
| 数值 | 编造数字 / 对不上 / 一个数字都不给 | `模型成句与实测数据不一致` |
| 状态 | 数据是离线却说在线 | `模型把在线状态说反了` |
| 有无数据 | 查到了记录却说没有数据 | `模型谎称没有数据` |
| 语言 | 整段英文 / 跑飞复读 | `模型输出成英文` |

上线后 `grep -c` 这几条日志，就是「模型离可用还差多远」的直接指标。

## 3. 服务器上的准备

**顺序很重要：先上传，再 npm ci。** `npm ci` 读的是当前目录的 `package.json` + `package-lock.json`，
上传前执行会按旧 `package.json` 装依赖，新代码会因缺 `@modelcontextprotocol/sdk` 而启动失败。

### 3.1 上传改动的文件（在本地 Windows 上执行）

```powershell
scp iot-backend\iot-mcp-server.mjs iot-backend\mcp-client.js iot-backend\agent-server.js `
    iot-backend\package.json iot-backend\package-lock.json iot-backend\.env.example `
    root@<YOUR_SERVER_IP>:/opt/iot-backend/
# 只传验收脚本，不要用 scp -r 整目录（会把 dev-fake-* 本地桩一起传上去）
scp iot-backend\scripts\test-mcp.mjs root@<YOUR_SERVER_IP>:/opt/iot-backend/scripts/
```

### 3.2 生成 .env（在服务器上执行）

```bash
cd /opt/iot-backend
cp .env.example .env && chmod 600 .env
vi .env          # 填 MySQL / MQTT 真实值；建议 AGENT_HOST=127.0.0.1
```

### 3.3 安装依赖并校验（必须在 /opt/iot-backend 下）

```bash
cd /opt/iot-backend
npm -v           # 需要 npm >= 9（lock 为 v3）
npm ci           # 必须配合 package-lock.json；会先清空 node_modules
# 如果服务器上 node_modules 里有手工改过的包，改用 npm install（增量，但版本可能漂移）
node --check agent-server.js && node --check mcp-client.js && node --check iot-mcp-server.mjs
```

> `npm ci` 与 `npm install` 的区别：`ci` 严格按 lock 装、先删 `node_modules`、**不改写**
> `package.json` / `package-lock.json`；两者不同步时直接报错。适合部署。

> **为什么必须连 `package-lock.json` 一起上传**：`package.json` 里是 `^1.32.2`，没有 lock 时服务器会
> 重新解析，可能装到更新的版本；本地验证通过的是 lock 里那 158 个包（SDK 1.32.2 / zod 3.25.76）。
> 该 lock 为 v3、不含 `fsevents` 等平台绑定包，Linux 上可直接用。

> **Node 版本**：MCP SDK 1.32 使用全局 Web Crypto（Node 19+ 才默认暴露）。代码里已加一行 shim
> （`if (!globalThis.crypto) globalThis.crypto = webcrypto`），本机 Node 18.19.0 实测可用。
> 仍建议服务器装 Node 20/22 LTS；升级后 shim 自动跳过。安装时的 `EBADENGINE @hono/node-server`
> 告警不影响 Express 通道。

## 4. llama-server 启动参数（重要）

实测：系统提示词 351 字符（约 250 token）+ 5 个工具 schema（约 450 token）+ 一次工具返回
（约 200～600 token），最坏情况仍会顶到 1024。原参数 `-c 1024` 偏小，建议 **`-c 2048`**：

```bash
/opt/llama.cpp/build/bin/llama-server \
  -m /opt/iot-llm/models/qwen2.5-0.5b-instruct-q4_k_m.gguf \
  --host 127.0.0.1 --port 8081 \
  -c 2048 -t 2 --parallel 1 --jinja
```

## 5. systemd 常驻

`/etc/systemd/system/iot-mcp.service`：

```ini
[Unit]
Description=IoT read-only MCP server (127.0.0.1:3003)
After=network.target mysql.service

[Service]
Type=simple
WorkingDirectory=/opt/iot-backend
EnvironmentFile=/opt/iot-backend/.env
ExecStart=/usr/bin/node /opt/iot-backend/iot-mcp-server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/iot-agent.service`：

```ini
[Unit]
Description=IoT agent server (3001, local LLM + MCP)
After=network.target iot-mcp.service

[Service]
Type=simple
WorkingDirectory=/opt/iot-backend
EnvironmentFile=/opt/iot-backend/.env
ExecStart=/usr/bin/node /opt/iot-backend/agent-server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/iot-llm.service`：

```ini
[Unit]
Description=Local llama-server (Qwen2.5-0.5B)
After=network.target

[Service]
Type=simple
ExecStart=/opt/llama.cpp/build/bin/llama-server \
  -m /opt/iot-llm/models/qwen2.5-0.5b-instruct-q4_k_m.gguf \
  --host 127.0.0.1 --port 8081 -c 2048 -t 2 --parallel 1 --jinja
Restart=always
RestartSec=5
MemoryMax=1200M

[Install]
WantedBy=multi-user.target
```

启用：

```bash
systemctl daemon-reload
systemctl enable --now iot-llm iot-mcp iot-agent
systemctl status iot-mcp iot-agent iot-llm --no-pager
```

nginx **不需要改**：`/api/agent/` 已反代到 3001；3003/8081 只监听回环，不要对公网放开。

### 5.1 临时启停（2G 机器不用时关掉，省内存 / 不卡终端）

三个服务的内存占用差别很大，**关哪个才有用**要看清楚：

| 服务 | 常驻内存（估） | 关掉后失去什么 |
|---|---|---|
| `iot-llm`（llama-server） | **约 400～700MB** | 只有「闲聊」变固定话术；**数据问答照常**（润色默认关闭） |
| `iot-agent`（Node） | 约 60～90MB | 全部 `/api/agent/*` 接口 |
| `iot-mcp`（Node） | 约 50～80MB | 智能体取数（图表、小程序不受影响） |

关键结论：`AGENT_MODEL_PHRASING=0` 时数据类问题根本不调用大模型，
所以只想「问数据能答」时，可以直接停 `iot-llm`，省下最多内存。

```bash
# 看谁在吃内存
free -h
ps -eo pid,rss,comm --sort=-rss | head -6

# 停（临时，重启服务器后仍会自启，因为 unit 是 enable 的）
systemctl stop iot-llm
# 起
systemctl start iot-llm
# 重启（改了代码用这个）
systemctl restart iot-agent

# 连开机也不启动
systemctl disable --now iot-llm
# 恢复开机自启
systemctl enable --now iot-llm
```

常用组合：

| 场景 | 命令 | 效果 |
|---|---|---|
| **只保留数据问答**（最省，推荐日常） | `systemctl stop iot-llm` | 数据问答正常；闲聊回固定话术 |
| 完全不用智能体 | `systemctl stop iot-agent iot-mcp iot-llm` | 前端图表、小程序数据不受影响 |
| 恢复完整功能 | `systemctl start iot-llm iot-mcp iot-agent` | 先 llm/mcp，最后 agent |

启停顺序：**启动** llm → mcp → agent；**停止**反过来，先 agent。

两个注意点：

1. `Restart=always` **不会**和 `systemctl stop` 打架：手动 stop 是管理员意图，systemd 不会立刻拉起，
   只有进程异常退出才自动重启。
2. 停掉 `iot-llm` 后务必确认 `AGENT_MODEL_PHRASING=0`，否则每次数据问答都会去连 8081、等 30 秒超时
   再退回模板——从「卡」变成「更卡」。

### 5.2 终端卡顿先量一下再关

```bash
free -h                 # available 小于 150MB 且 swap 在涨 → 内存压力
vmstat 1 5              # us/sy 高 → CPU；si/so 非 0 → 正在换页（最卡）
systemctl status iot-llm --no-pager | head -12
```

`si/so` 持续非 0 说明已经在用 swap，停 `iot-llm` 立刻见效；
如果只是 SSH 回显慢，先试 `ssh -o ServerAliveInterval=30 root@<YOUR_SERVER_IP>`，或改用 `mosh`。

## 6. 验收命令与预期

```bash
# 1) MCP 自身健康（含两端时钟，可判断时区问题）
curl -s http://127.0.0.1:3003/health | python3 -m json.tool
# 期望 "tools": 5，且 db_now 与 node_now 是同一时刻

# 2) 工具清单 + 真实取数
cd /opt/iot-backend && node scripts/test-mcp.mjs
# [2/2] 工具数量：5
#   get_latest_data / get_recent_records / get_history_data / get_network_overview / get_prediction

# 3) 只读校验：GET 必须 405
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3003/mcp

# 4) 智能体对话
curl -s -X POST http://127.0.0.1:3001/api/agent/chat \
  -H 'Content-Type: application/json' \
  -d '{"userInput":"节点1现在状态如何？"}'

# 5) 本地模型可用
curl -s http://127.0.0.1:8081/health
```

前端契约不变：`/api/agent/chat` 仍返回 `{"status":"ok","answer":"..."}`。

### 6.1 怎么确认跑的是最新代码

```bash
curl -s http://127.0.0.1:3001/health | python3 -m json.tool
# build 字段是启动时对 agent-server.js 算的 sha256 前 12 位
# 本地对比：sha256sum agent-server.js | cut -c1-12
```

`features` 里出现 `db-side-time-math`、`history-range-resolver` 才说明是这一版；
`tool_mode` / `model_phrasing` 用来确认 `.env` 是否生效。

> 当前版本指纹：**`018de0beb47f`**（改了代码就会变，以本机 `sha256sum` 为准）。

### 6.2 排障：明明离线却说在线 / 问数据说没数据

**在线判定规则**：取该设备最新一条记录，`age = TIMESTAMPDIFF(SECOND, created_at, NOW())`，
`0 ≤ age ≤ ONLINE_MINUTES×60` 即在线（时间计算全在 MySQL 里做，不受 Node 时区影响）。

按顺序查四步：

```bash
# 1) 两端时钟
curl -s http://127.0.0.1:3003/health | python3 -m json.tool

# 2) 数据库真相（业务账号即可，只要有 SELECT）
mysql -u iotuser -p iot_data <<'SQL'
SELECT NOW() AS db_now, @@session.time_zone AS tz, UTC_TIMESTAMP() AS utc_now;
SELECT DISTINCT node_id FROM device_lora;
SELECT DISTINCT device_id FROM device_dust;
SELECT node_id, MAX(created_at) AS last_ts,
       TIMESTAMPDIFF(SECOND, MAX(created_at), NOW()) AS age_s,
       COUNT(*) AS rows_1d
FROM device_lora
WHERE created_at >= NOW() - INTERVAL 1 DAY
GROUP BY node_id;
SQL

# 3) 绕开大模型看工具原始输出
cd /opt/iot-backend && node scripts/test-mcp.mjs

# 4) 智能体答案
curl -s -X POST http://127.0.0.1:3001/api/agent/chat -H 'Content-Type: application/json' \
  -d '{"userInput":"节点1现在状态如何？"}'
```

| 现象 | 结论 |
|---|---|
| 第 2 步 `age_s` 很大，第 4 步却说在线 | 跑的是旧代码 → 看 `/health` 的 `build` |
| `db_now` 与 `node_now` 差 8 小时 | 时区不一致（本版已把时间计算下推 MySQL，不会再影响判定） |
| 第 3 步 `found:true` 但第 4 步说没数据 | 意图路由/格式化问题 → 看 `[Agent] 意图解析` |
| 第 3 步 `found:false` | 该 `node_id` 在库里没有行 → 查 MQTT 入库与拼写 |
| 所有设备停在同一分钟 | 是入库服务挂了，不是设备问题 |

查上报周期（用来定 `ONLINE_MINUTES`）：

```sql
SELECT node_id,
       COUNT(*) AS n,
       TIMESTAMPDIFF(SECOND, MIN(created_at), MAX(created_at)) / GREATEST(COUNT(*)-1,1) AS avg_gap_s
FROM device_lora
WHERE created_at >= NOW() - INTERVAL 2 HOUR
GROUP BY node_id;
```

### 6.3 排障：历史 / 多条数据答不对

每次工具调用都会打一行日志，这是最快的判据：

```
[Agent] 意图解析: kind=history device=node_1 n=3
[Agent] 工具 get_recent_records {"device_id":"node_1","limit":3} -> 578B 252ms
```

`args` 就是实际发给 MCP 的参数——`limit`、`start_time`、工具名不对，一眼可见。

返回条数规则：

| 提问 | 行为 |
|---|---|
| 「最后 3 条」「最近五条」 | → `get_recent_records`，**不套时间窗口**，逐条列明细 |
| 「昨天的数据」「最近 3 小时」 | → `get_history_data`，带区间；≤5 条列明细，否则给区间+均值 |
| 明确说了 N 条 | 最多列 10 条，超出时注明「共 N 条，仅列最近 10 条」 |
| 「最近的数据」「状态」 | → `get_latest_data`，单条最新 |

单次上限：`get_recent_records` 50 条、`get_history_data` 500 条（agent 侧夹到 50），防止撑爆上下文。

常见现象与原因：

| 现象 | 原因 | 处理 |
|---|---|---|
| 问「最后 3 条」只回 1 条 | 旧版把「…条」当成「最新数据」 | 升级到带 `record-count` 的版本 |
| 问「最后 3 条」答「该时间段内没有数据」 | 旧版套了 24 小时窗口 | 本版改用 `get_recent_records` |
| 历史问题回一大段英文/乱码 | 模型润色跑飞或上下文超限 | `AGENT_MODEL_PHRASING=0`（默认） |
| 「共 N 条，仅列最近 10 条」 | 正常的截断 | 想看全就查 SQL |
| `limit` 与提问不符 | 意图解析错 | 看 `意图解析` 的 `n=` |

## 7. 回滚

```bash
cd /opt/iot-backend
mv agent-server.js agent-server.js.broken
cp agent-server.js.bak agent-server.js
systemctl restart iot-agent
```

`.env` 里保留旧的 `LLM_API_URL` / `LLM_API_KEY` / `LLM_MODEL` 不影响新代码（已不再读取）。

## 8. 已知限制

1. **只读**：控制类工具（`prepare_device_command` / `execute_device_command` 两步确认 + 审计表）未实现。
2. `/api/agent/setReportInterval` 仍直连 MQTT 下发，未接 MCP，也未做二次确认。
3. `get_history_data` 默认只回 12 条、`get_recent_records` 上限 50 条，都是为了不撑爆 `-c 2048`；
   需要更多明细请显式传 `limit` 或直接查 SQL。
4. 时间计算已全部下推 MySQL（`TIMESTAMPDIFF` / `FROM_UNIXTIME`），Node 与 MySQL 时区不一致也不会偏移。
5. `iot-backend/env.txt` 是历史遗留明文口令，建议服务器上删除或 `chmod 600`，统一改用 `.env`。
6. 本地实测：tools/list 返回 5 个工具、`GET /mcp` 返回 405、工具失败返回 `isError` 且不抛异常、
   `/api/agent/chat` 在模型与数据库都不可用时仍返回合规的 `{status,answer}`。
   **真实数据下的格式化输出需在服务器上按第 6 节核对**（本地无 MySQL）。
7. 0.5B 的 tool calling 不稳定，默认（`AGENT_TOOL_MODE=auto`）不依赖模型选工具；
   模型只做可选润色且必须通过四道校验。等微调稳定后再切 `llm`。
8. `scripts/dev-fake-mcp.mjs` 与 `scripts/dev-fake-llm.mjs` 是**本地调试脚本**（不连库、不需要模型），
   用来验证「编造会被拦下」；**不要部署到服务器**。

## 9. 从本地小模型切到外接大模型（同一个接口）

**结论：接口不变，改 3 行配置 + 停一个服务即可；代码只加了一个可选的 Authorization 头，已经改好。**

本地 llama-server 与外接 API 都是 OpenAI 兼容的 `/v1/chat/completions`，
`agent-server.js` 发的请求体完全一致，唯一的差别是**外接要带 API Key**。

### 9.1 切换步骤

```bash
cd /opt/iot-backend
vi .env

# 改这三行（外接示例，按厂商选）
#   LOCAL_LLM_URL=https://api.deepseek.com/v1/chat/completions
#   LOCAL_LLM_MODEL=deepseek-chat
#   LOCAL_LLM_API_KEY=sk-xxxxxxxx
# 建议顺手把 max_tokens 调大给「解释/日报」留余量
#   LOCAL_LLM_MAX_TOKENS=800

systemctl restart iot-agent          # 只重启 agent
systemctl disable --now iot-llm      # 停掉本地模型（unit 文件保留，随时能回来）
```

切回本地：

```bash
# 把三行改回本地值
#   LOCAL_LLM_URL=http://127.0.0.1:8081/v1/chat/completions
#   LOCAL_LLM_MODEL=qwen2.5-0.5b-instruct
#   LOCAL_LLM_API_KEY=
systemctl enable --now iot-llm
systemctl restart iot-agent
```

> `systemctl disable --now` 只是"不启动 + 不开机自启"，**unit 文件和模型文件都不动**，
> `enable --now` 就恢复。想彻底不占内存但保留一切，用 `stop` 即可（但重启服务器会自启）。

### 9.2 常见厂商端点（都是 OpenAI 兼容）

| 厂商 | `LOCAL_LLM_URL` | `LOCAL_LLM_MODEL` 示例 |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1/chat/completions` | `deepseek-chat` |
| 阿里通义（兼容模式） | `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions` | `qwen-plus` |
| 智谱 | `https://open.bigmodel.cn/api/paas/v4/chat/completions` | `glm-4-flash` |
| OpenAI | `https://api.openai.com/v1/chat/completions` | `gpt-4o-mini` |

注意查各家的"兼容模式"文档——必须是 OpenAI 格式的 `/chat/completions`，原生私有协议不行。

### 9.3 验证

```bash
curl -s http://127.0.0.1:3001/health | python3 -m json.tool | grep -E 'llm_url|llm_model|llm_auth'
# llm_auth 应为 true；llm_url / llm_model 应为你填的值

curl -s -X POST http://127.0.0.1:3001/api/agent/chat -H 'Content-Type: application/json' \
  -d '{"userInput":"节点1现在状态如何？"}'
```

失败时的日志会带真实原因（不再只有 "status code 401"）：

```
[Agent] 模型成句失败，改用模板答案: 大模型调用失败 HTTP 401: {"error":{"message":"invalid api key"}}
[Agent] 模型成句失败，改用模板答案: 大模型调用失败：timeout of 30000ms exceeded
```

好消息是**失败了也不会答错**——自动退回模板答案，接口照常返回 `{status,answer}`。

### 9.4 换成大模型后建议顺手打开的两个开关

| 变量 | 建议 | 原因 |
|---|---|---|
| `AGENT_MODEL_PHRASING` | `1` | 大模型润色质量远好于 0.5B，四道校验仍会兜底 |
| `AGENT_TOOL_MODE` | `llm`（可选） | 大模型 tool calling 稳定，可让它自己挑工具；出问题随时改回 `auto` |

切换顺序建议：先只开 `phrasing=1` 观察一两天，再试 `tool_mode=llm`。

### 9.5 三个注意点

1. **出网**：服务器需要能访问对应 API 的 443 端口。先 `curl -I https://api.deepseek.com` 确认。
2. **隐私**：设备数据与用户问题会发到外部，敏感项目要评估；本地模型是唯一不出网的选项。
3. **超时**：推理模型首 token 可能超过 30 秒，`LOCAL_LLM_TIMEOUT_MS` 按需调到 60000。
