# Web 管理后台

面向环境监测平台运维人员的单页管理界面，使用原生 HTML、CSS 和 JavaScript 实现，无前端构建步骤。后台通过 HTTP API 读取设备数据、处理告警、查看预测并与智能助手交互。

## 功能页面

| 页面 | 功能 |
|---|---|
| 运行总览 | 环境监测站与 LoRa 节点状态、PM2.5、待处理告警和设备对比 |
| 设备管理 | 查看设备最新数据、在线状态及编辑设备台账 |
| 历史分析 | 按设备和日期查询历史记录、查看趋势并导出 CSV |
| 告警中心 | 按状态 / 级别 / 设备筛选，确认、恢复、扫描和配置邮件通知 |
| 趋势预测 | 选择节点和预测步数，显示 PM2.5 中位预测、区间和阈值 |
| 智能助手 | 发送设备与环境问题，显示 Agent 回答及当前设备上下文 |
| 系统设置 | 配置服务 API 地址、主题、自动刷新和页面显示选项 |

## 文件结构

```text
iot-web-admin/
├── index.html       # 登录页、侧边导航、应用容器与静态资源入口
├── app.js           # 页面模板、API 调用、交互和状态管理
├── styles.css       # 登录页、侧栏、表格、图表、弹窗和响应式样式
└── server.js        # 本地静态资源预览服务器
```

## 本地预览

需要安装 Node.js。该目录没有额外 npm 依赖：

```bash
cd iot-web-admin
node server.js
```

默认打开 `http://localhost:4173`。可通过 `PORT` 指定其他静态服务器端口：

```bash
PORT=8080 node server.js
```

`server.js` 只提供静态 HTML、CSS 和 JavaScript，不会启动后端 API、MySQL 或 MCP 服务。页面登录及数据功能需要相应后端已经部署并可从浏览器访问。

## API 地址与登录

前端默认将设备 API、Agent API 和预测 API 设置为当前页面来源（`location.origin`）。如果静态页面和 API 不在同一域名，可在登录后打开“系统设置”，配置：

- `deviceApi`：设备查询和设备控制 API 地址。
- `agentApi`：Agent、告警、台账和认证 API 地址。
- `predictionApi`：趋势预测 API 地址。

账号验证由后端完成，不在前端硬编码账号或密码。首次使用需按后端 `.env.example` 和 [后端部署说明](../iot-backend/README.md) 配置管理员用户名、密码哈希和 token 密钥。认证 token 存储在浏览器 `localStorage`；登出或认证失效时，前端会清除 token 并返回登录页。

部署在独立域名时，应在后端配置反向代理与 CORS，并优先使用 HTTPS。生产部署不要启用公开匿名管理 API。

## 交互与数据

- 页面导航、快捷问题和大部分页面模板在 `app.js` 中生成。
- 运行总览从 Agent API 获取设备状态，页面会按设置定时刷新。
- 历史查询使用设备 API；导出在浏览器端生成 CSV。
- 告警和台账操作使用需要认证的 Agent 管理接口。
- 智能助手通过 `POST /api/agent/chat` 发送 `userInput`。
- 预测页面调用预测服务健康检查和 PM2.5 预测 API。UI 可选择多个步数，但服务是否接受取决于当前部署的模型元数据 `max_horizon`；仓库当前 ONNX 模型包只声明支持 1 个预测步，超出时预测服务会返回 422。

## 部署提示

可以将此目录作为静态站点由 Nginx 或其他 Web 服务器托管。部署时：

1. 通过 HTTPS 提供页面。
2. 配置设备 API、Agent API 和预测 API 的目标地址。
3. 配置后端 CORS / 反向代理规则，确保 API 路由与前端预期一致。
4. 确认登录、设备读取、告警、台账和预测功能分别连到正确服务。
5. 不要把 `.env`、数据库密码、SMTP 凭据、模型 API Key 或管理 token 放入静态资源。

建议检查浏览器开发者工具 Network 面板中的 API 请求状态；如果登录页面可见但数据无法加载，通常需要检查 API 地址、CORS、反向代理和服务端认证配置。

## 相关文档

- [根项目说明](../README.md)
- [后端与 Agent 服务](../iot-backend/README.md)
- [PM2.5 预测服务](../iot-prediction-service/README.md)
- [本地 UI 预览与截图](../ui-preview/README.md)
- [运行总览截图](../ui-preview/screenshots/dashboard.png)
- [智能助手真实对话截图](../ui-preview/screenshots/assistant.png)
