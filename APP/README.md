# 微信小程序与云函数

`APP` 包含微信小程序前端、微信云开发函数，以及微信开发者工具项目配置。小程序用于现场查看环境监测数据、LoRa 节点状态和历史记录，并提供设备运维智能助手入口。

## 功能概览

- **首页**：切换查看 NB-IoT 环境监测站和 LoRa 节点数据，显示测量值、更新时间和在线状态。
- **设备概览**：查询 7 个 LoRa 节点的最新数据，并获取网关状态和节点健康信息。
- **历史记录**：按设备与日期范围查询历史数据。
- **设备控制**：向扬尘监测站下发上报间隔设置命令。
- **智能助手**：通过后端 Agent API 查询设备状态、环境数据和网关概况。
- **个人中心**：提供个人资料、显示设置、帮助和联系入口。

## 目录结构

```text
APP/
├── project.config.json                 # 微信开发者工具项目配置
├── uploadCloudFunction.sh              # 示例云函数部署命令
├── miniprogram/
│   ├── app.js                          # 小程序启动及云环境初始化
│   ├── app.json                        # 页面路由、窗口和 TabBar 配置
│   ├── app.wxss                        # 全局样式
│   ├── envList.js                      # 云环境列表配置
│   ├── pages/
│   │   ├── index/                      # 监测首页与 Agent 对话
│   │   ├── history/                    # 历史数据查询
│   │   ├── profile/                    # 个人资料与设置
│   │   └── example/                    # 示例页面
│   ├── components/                     # 可复用小程序组件
│   └── images/                         # 图标和界面资源
└── cloudfunctions/
    ├── getLatestSensorData/             # 从 CloudBase 读取最新节点数据
    ├── ingestSensorData/                # 接收、校验并保存传感器数据
    └── quickstartFunctions/             # CloudBase 功能示例
```

## 数据访问方式

小程序前端当前主要通过 HTTPS 请求独立的 Node.js 后端：

| 用途 | 请求路径 |
|---|---|
| 环境监测站最新数据 | `GET /api/device/latest?deviceId=NBIOT_BC26` |
| LoRa 节点最新数据 | `GET /api/agent/getLatestNodeData?nodeId=node_1` |
| 网关概况 | `GET /api/agent/summarizeGatewayStatus` |
| 节点健康信息 | `GET /api/agent/analyzeNodeHealth?nodeId=node_1` |
| 历史数据 | `GET /api/device/history` |
| 下发上报间隔 | `POST /api/device/control` |
| 智能助手对话 | `POST /api/agent/chat` |

`pages/index/index.js` 和 `pages/history/index.js` 中的 `API_BASE_URL` / `AGENT_API_URL` 是示例域名，发布前需换成实际 HTTPS 地址。真机运行时，请将域名配置到微信公众平台的服务器域名白名单；Agent 服务通常通过 Nginx 反向代理，不要在小程序中直连仅绑定回环地址的后端端口。

### CloudBase 函数

CloudBase 函数是另一条数据访问/接收路径：

- `getLatestSensorData` 从 `sensor_latest` 集合读取网关对应数据，并补齐节点 1～3 的缺省状态。
- `ingestSensorData` 验证 `INGEST_TOKEN` 后，将收到的有效节点分别写入 `sensor_data` 历史集合和 `sensor_latest` 最新集合。
- `quickstartFunctions` 是 CloudBase 快速开始示例，包含集合读写、OpenID 和小程序码相关示例，不属于设备数据主链路。

当前小程序首页直接请求 Node.js REST API；CloudBase 函数保留为独立部署选项。若启用 `ingestSensorData`，需在云函数环境变量中配置 `INGEST_TOKEN`，设备端请求必须携带匹配的 token。不要把正式 token 提交到仓库或写入公开代码。

## 页面说明

### 首页

首页根据 `currentDeviceType` 在环境监测站和 LoRa 设备间切换。LoRa 视图展示节点 1～7，并调用后端获取最新数据；页面支持手动刷新、定时轮询、节点详情和健康状态展示。扬尘设备支持设置上报间隔，设置请求由后端通过 MQTT 下发。

智能助手调用 `POST /api/agent/chat`，请求体为：

```json
{
  "userInput": "节点 1 当前在线吗？"
}
```

成功响应中使用 `answer` 字段显示回答。网络失败或服务异常时，小程序显示提示信息。

### 历史页面

页面默认选择最近 7 天，用户可切换设备、选择开始和结束日期，再调用 `/api/device/history`。时间以毫秒时间戳传给后端。

### 个人中心

提供头像和昵称选择、显示设置、联系开发者和帮助入口。部分资料与设置目前保存在页面运行状态中，并非服务端账号系统。

## 开发与运行

1. 安装并打开[微信开发者工具](https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html)。
2. 导入 `APP` 目录。
3. 在 `APP/project.private.config.json` 中配置自己的小程序 AppID（该文件已被 `.gitignore` 忽略）；`project.config.json` 保持 `wxYOUR_APPID` 占位，不要提交真实 AppID。
4. 在 `miniprogram/app.js` 中配置自己的 CloudBase 环境 ID（若使用云能力）。
5. 在首页与历史页配置正确的 HTTPS API 域名，并确认微信公众平台已配置合法服务器域名。
6. 启动所需后端服务和数据库，在开发者工具中编译、预览。

本项目配置了 `miniprogramRoot` 和 `cloudfunctionRoot`，可以在开发者工具中分别开发小程序和云函数。各云函数目录包含自己的 `package.json`；部署时按微信云开发控制台或开发者工具提示安装、上传云端依赖并发布函数。

## 当前配置注意事项

- `project.config.json` 中的 `appid` 是占位值 `wxYOUR_APPID`；本地真实 AppID 写在被忽略的 `project.private.config.json`，不要提交。
- 小程序首页和历史页中的 API 地址为 `https://your-domain.example` 示例值。
- `app.js` 中配置了一个 CloudBase 环境 ID；使用其他环境时应改为目标环境。
- `app.json` 注册了 `pages/debug/index`，但当前目录未包含对应页面文件；若开发者工具因此报告页面缺失，请补充调试页或从页面路由配置中移除该项。
- `envList.js` 当前为空环境列表，不能用于选择云环境。
- `ingestSensorData` 的 HTTP 触发器配置为匿名触发，因此必须保持函数内的 token 校验，并在云平台设置受保护的 `INGEST_TOKEN`。

## 相关服务

- [Node.js 后端、Agent 与 MCP](../iot-backend/README.md)
- [PM2.5 预测服务](../iot-prediction-service/README.md)
- [Web 管理后台](../iot-web-admin/README.md)
