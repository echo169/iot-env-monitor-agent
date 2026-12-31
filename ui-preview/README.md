# 本地 UI 预览与截图

`preview-server.cjs` 用于在没有 MySQL、Node 后端和预测服务的情况下检查 `iot-web-admin` 的页面排版与交互。它读取真实的 `index.html`、`app.js`、`styles.css`，只把后端请求替换成固定桩数据。**它不是生产服务，不要部署到服务器。**

## 启动

在仓库根目录执行：

```bash
node ui-preview/preview-server.cjs
```

默认地址：`http://127.0.0.1:4174/`。可用环境变量 `PREVIEW_PORT` 修改端口，按 `Ctrl+C` 停止。

常用查询参数：

| 参数 | 作用 |
| --- | --- |
| `page=prediction` | 直接进入趋势预测页 |
| `node=node_3&steps=24` | 指定预测节点与步数 |
| `run=1` | 自动触发预测，用于检查图表与指标 |
| `run=history&node=node_3` | 打开历史分析并自动查询指定节点 |
| `theme=teal` | 切换主题色 |
| `health=down` | 模拟预测服务未部署 |
| `summary=down` | 模拟总览接口失败 |

## 截图

`ui-preview/screenshots/` 下包含：

- `assistant.png`：**真实对话截图**。节点 1 当时已离线，Agent 仍返回最新状态和最近 3 条历史记录。
- `dashboard.png`：运行总览。
- `devices.png`：设备管理。
- `history.png`：历史分析。
- `alerts.png`：告警中心。
- `prediction.png`：PM2.5 预测页面。
- `prediction-unavailable.png`：预测服务未部署时的回退状态。
- `settings.png`、`settings-advanced.png`：系统设置。

> 除 `assistant.png` 外，其余截图由本地桩数据渲染，仅用于界面展示；预测图不代表真实模型输出。

## 相关文档

- [根项目说明](../README.md)
- [Web 管理后台](../iot-web-admin/README.md)
