# Web 管理系统制作 Skill

## 目标

为现有 LoRa / NB-IoT 物联网环境监测系统制作一个可部署到服务器的 Web 管理系统。系统应支持浏览器登录访问，功能覆盖设备监控、历史数据、告警、预测模型、智能问答、系统设置等模块，并具备清晰、美观、适合长期使用的管理后台界面。

本 skill 的执行原则是：先搭建稳定框架，再接入数据接口，然后完善核心业务功能，最后优化视觉设计、交互体验和部署运维。

## 一、现有数据接口整理

### 1. 设备数据服务

来源文件：`iot-backend/getdata.js`

| 方法 | 路径 | 用途 | 主要参数 |
| --- | --- | --- | --- |
| GET | `/api/device/latest` | 查询设备最新数据 | `deviceId` |
| GET | `/api/device/history` | 查询设备历史数据 | `deviceId`, `startTime`, `endTime` |
| POST | `/api/device/control` | 下发 dust 设备控制指令 | `deviceId`, `command`, `value` |

注意：

- dust 设备 ID 当前为 `NBIOT_BC26`。
- dust 设置上报间隔时应使用：

```json
{
  "deviceId": "NBIOT_BC26",
  "command": "set_interval",
  "value": 1800
}
```

### 2. 智能体服务

来源文件：`iot-backend/agent-server.js`

| 方法 | 路径 | 用途 | 主要参数 |
| --- | --- | --- | --- |
| GET | `/health` | 智能体服务健康检查 | 无 |
| GET | `/api/agent/getLatestNodeData` | 查询 LoRa 节点最新数据 | `nodeId` |
| GET | `/api/agent/getNodeHistory` | 查询 LoRa 节点历史数据 | `nodeId` |
| POST | `/api/agent/setReportInterval` | 设置 LoRa 上报间隔，当前 Web 可先不开放 | `deviceId`, `intervalSeconds` |
| GET | `/api/agent/analyzeNodeHealth` | 分析节点健康状态 | `nodeId` |
| GET | `/api/agent/summarizeGatewayStatus` | 获取系统概览 | 无 |
| POST | `/api/agent/chat` | 智能问答 | `userInput` |

### 3. 前端统一 API 层建议

Web 不应在页面中散落请求地址，应集中封装：

```text
src/api/device.ts
src/api/agent.ts
src/api/auth.ts
src/api/prediction.ts
```

建议统一返回结构：

```ts
type ApiResult<T> = {
  status: 'ok' | 'error';
  data?: T;
  message?: string;
};
```

后端若暂时无法统一格式，前端 API 层负责适配。

## 二、推荐技术栈

### 1. 前端

建议使用：

- Vue 3 + Vite + TypeScript
- Pinia 状态管理
- Vue Router
- ECharts 图表
- Element Plus 或 Naive UI 组件库
- Axios 请求库

也可以使用 React + Vite + TypeScript + Ant Design。若团队成员更熟 Vue，优先 Vue。

### 2. 后端

当前已有 Node.js / Express 后端，可继续沿用。

建议新增一个 Web 后端聚合层，或在现有后端中补充：

- 登录认证
- 用户权限
- 统一接口鉴权
- Web 专用统计接口
- 模型预测接口
- 告警记录接口

### 3. 部署

建议：

- Nginx 部署 Web 静态文件
- Nginx 反向代理 API
- PM2 管理 Node.js 服务
- MySQL 存储设备数据、用户、告警、模型结果

## 三、实施步骤

## 阶段 1：项目框架搭建

### 目标

先做出一个能登录、能进入后台、能切换页面的基础框架。

### 步骤

1. 创建 Web 项目：

```bash
npm create vite@latest iot-web-admin -- --template vue-ts
```

2. 安装依赖：

```bash
npm install axios pinia vue-router echarts element-plus
```

3. 建立目录结构：

```text
src/
  api/
    device.ts
    agent.ts
    auth.ts
    prediction.ts
  assets/
  components/
    AppHeader.vue
    AppSidebar.vue
    StatusBadge.vue
    MetricCard.vue
    ChartPanel.vue
    DeviceTable.vue
  layouts/
    AdminLayout.vue
  router/
    index.ts
  stores/
    auth.ts
    device.ts
  views/
    Login.vue
    Dashboard.vue
    Devices.vue
    History.vue
    Alerts.vue
    Prediction.vue
    Assistant.vue
    Settings.vue
```

4. 先实现路由和布局：

- 登录页
- 左侧导航栏
- 顶部状态栏
- 内容区
- 页面切换

5. 先使用 mock 数据填充界面，避免一开始就被后端接口阻塞。

### 验收标准

- 能打开登录页。
- 登录后进入后台首页。
- 左侧菜单可以切换页面。
- 页面在 1366px 桌面屏和普通笔记本屏幕上布局正常。

## 阶段 2：统一 API 与数据模型

### 目标

让 Web 前端用统一方式访问设备接口和智能体接口。

### 步骤

1. 建立 Axios 实例：

```ts
import axios from 'axios';

export const request = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL,
  timeout: 10000,
});
```

2. 在 `.env` 中配置：

```text
VITE_API_BASE_URL=https://api.example.com
```

开发阶段可先使用：

```text
VITE_API_BASE_URL=http://<YOUR_SERVER_IP>:3000
VITE_AGENT_API_BASE_URL=http://<YOUR_SERVER_IP>:3001
```

3. 封装设备接口：

```ts
export function getDeviceLatest(deviceId: string) {
  return request.get('/api/device/latest', { params: { deviceId } });
}

export function getDeviceHistory(params: {
  deviceId: string;
  startTime: number;
  endTime: number;
}) {
  return request.get('/api/device/history', { params });
}

export function setDustInterval(value: number) {
  return request.post('/api/device/control', {
    deviceId: 'NBIOT_BC26',
    command: 'set_interval',
    value,
  });
}
```

4. 封装智能体接口：

```ts
export function getGatewaySummary() {
  return agentRequest.get('/api/agent/summarizeGatewayStatus');
}

export function getLatestNodeData(nodeId: string) {
  return agentRequest.get('/api/agent/getLatestNodeData', {
    params: { nodeId },
  });
}

export function analyzeNodeHealth(nodeId: string) {
  return agentRequest.get('/api/agent/analyzeNodeHealth', {
    params: { nodeId },
  });
}

export function chatWithAgent(userInput: string) {
  return agentRequest.post('/api/agent/chat', { userInput });
}
```

5. 建立统一设备数据模型：

```ts
type DeviceType = 'dust' | 'lora';

type DeviceStatus = {
  id: string;
  name: string;
  type: DeviceType;
  online: boolean;
  lastUpdate?: string;
};

type DustData = {
  temperature: number | string;
  humidity: number | string;
  noise: number | string;
  pm25: number | string;
  pm10: number | string;
  pressure: number | string;
  wind_speed: number | string;
  wind_direction: string;
  created_at: string;
};

type LoraData = {
  temperature: number | string;
  humidity: number | string;
  co2: number | string;
  ch2o: number | string;
  tvoc: number | string;
  pm25: number | string;
  pm10: number | string;
  adc1: number | string;
  adc2: number | string;
  adc3: number | string;
  created_at: string;
};
```

### 验收标准

- API 文件中没有页面 UI 逻辑。
- 页面只调用封装后的 API 函数。
- 请求失败时有统一错误提示。

## 阶段 3：首页 Dashboard

### 目标

做出 Web 系统最核心的实时监控首页。

### 功能

1. 系统概览：

- dust 在线状态
- LoRa 在线节点数量
- LoRa 离线节点数量
- 最近更新时间
- 当前告警数量

2. 关键指标卡片：

- PM2.5
- PM10
- 温度
- 湿度
- CO2
- TVOC
- 噪声

3. 节点列表：

- 节点名称
- 在线/离线状态
- 最新数据时间
- 健康状态
- 操作按钮：查看详情、查看历史、诊断

4. 图表：

- 最近 24 小时 PM2.5 趋势
- 温湿度趋势
- LoRa 节点在线数量变化
- dust 与 LoRa 指标对比

### 交互逻辑

- Dashboard 每 5 到 10 秒自动刷新一次。
- 鼠标悬停指标卡片时显示指标说明。
- 点击设备卡片进入设备详情。
- 离线或异常设备使用明确颜色提示。
- 刷新失败时不清空旧数据，而是在顶部显示“数据同步失败，正在重试”。

### 设计建议

Dashboard 应采用安静、专业、可扫描的管理后台风格：

- 主色：深青绿色 `#0F5F55`
- 辅色：青绿色 `#0F8F7A`
- 背景：浅灰绿 `#EEF7F4`
- 告警色：橙色 `#F6B84B`
- 异常色：红色 `#E15A4F`
- 成功色：绿色 `#22B87A`

卡片圆角建议 8px 左右，不要过度圆润。页面布局应适合长时间查看，不要做成营销页。

## 阶段 4：设备管理页面

### 目标

集中管理 dust 和 7 个 LoRa 节点。

### 功能

- 设备列表
- 设备详情抽屉
- 在线状态
- 最新数据
- 设备备注
- 设备位置
- 上报间隔设置
- 控制命令下发

### 页面结构

```text
顶部：筛选栏
中间：设备表格
右侧：设备详情抽屉
底部：分页或加载更多
```

### 设备表格字段

| 字段 | 说明 |
| --- | --- |
| 设备名称 | 工地扬尘监测站 / LoRa 节点 1 |
| 设备类型 | dust / lora |
| 在线状态 | 在线 / 离线 |
| 最新数据时间 | created_at |
| PM2.5 | 当前值 |
| 温度 | 当前值 |
| 湿度 | 当前值 |
| 健康状态 | 正常 / 告警 |
| 操作 | 详情 / 历史 / 诊断 |

### 交互逻辑

- 点击行打开详情抽屉。
- 表格支持类型筛选、状态筛选、名称搜索。
- 异常行使用浅红背景或左侧红色状态条。
- 详情抽屉中展示完整传感器数据。
- 控制命令需要二次确认。

## 阶段 5：历史数据与图表分析

### 目标

让用户可以按设备、日期范围、指标类型查询历史数据，并可视化趋势。

### 功能

- 选择设备类型
- 选择具体设备
- 选择日期范围
- 查询历史数据
- 表格展示
- 折线图展示
- CSV / Excel 导出

### 图表建议

1. PM2.5 / PM10 双折线图
2. 温度 / 湿度双轴图
3. CO2 / TVOC / 甲醛趋势图
4. 噪声趋势图
5. 电压变化图

### 交互逻辑

- 查询前校验日期范围。
- 查询中显示骨架屏或加载状态。
- 无数据时显示空状态，而不是空白页面。
- 图表支持缩放、悬浮提示、导出图片。
- 表格和图表联动，点击表格行可在图表中定位时间点。

## 阶段 6：告警管理

### 目标

建立可追踪、可处理、可复盘的告警系统。

### 告警类型

- 设备离线
- PM2.5 超标
- PM10 超标
- CO2 偏高
- TVOC 超标
- 甲醛超标
- 电压异常
- 数据长时间未更新

### 功能

- 告警列表
- 告警详情
- 告警等级
- 告警状态：未处理、处理中、已处理
- 告警处理备注
- 告警导出

### 交互逻辑

- Dashboard 顶部显示当前未处理告警数量。
- 告警列表按时间倒序。
- 高等级告警置顶。
- 处理告警时必须填写处理备注。
- 告警详情显示触发数据和阈值。

## 阶段 7：预测模型页面

### 目标

展示预测模型结果，为后续研究生毕业论文提供系统落地支撑。

### 功能

- PM2.5 / PM10 未来趋势预测
- 温湿度预测
- 节点离线风险预测
- 异常概率预测
- 模型误差评估
- 预测结果和真实数据对比

### 页面结构

```text
顶部：模型选择 + 设备选择 + 时间范围
中间：预测趋势图
右侧：预测摘要与风险等级
底部：误差指标与历史预测记录
```

### 模型接口建议

后端新增：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/prediction/latest` | 获取最新预测结果 |
| POST | `/api/prediction/run` | 手动触发预测 |
| GET | `/api/prediction/history` | 查询历史预测 |
| GET | `/api/prediction/metrics` | 查询模型评估指标 |

### 算法创新建议

可以考虑以下方向：

1. 多传感器融合预测  
   将 PM、温湿度、风速、气压、CO2 等作为联合输入，而不是单变量预测。

2. 自适应权重机制  
   根据不同环境状态动态调整各传感器权重。

3. 异常感知预测  
   在预测模型中加入异常检测分支，提高突变场景下的预测能力。

4. 轻量化时序模型  
   面向 2核2G 服务器，训练可在外部机器完成，服务器只部署轻量推理。

5. 物理规则约束  
   对温湿度、颗粒物变化范围加入合理边界，减少不合理预测。

### 交互逻辑

- 用户可以选择预测未来 1 小时、6 小时、24 小时。
- 预测曲线与真实曲线用不同颜色。
- 高风险时间段使用背景色标记。
- 鼠标悬停显示预测值、真实值、误差。
- 模型不可用时显示“预测服务未启动”，不要导致整个页面崩溃。

## 阶段 8：智能问答页面

### 目标

提供一个面向设备运维和环境监测的智能助手。

### 功能

- 查询设备状态
- 查询节点最新数据
- 查询历史趋势
- 解释告警原因
- 总结系统状态
- 生成运维建议

### 页面结构

```text
左侧：问题模板
中间：聊天窗口
右侧：上下文数据卡片
```

### 问题模板

- 当前有哪些设备离线？
- Dust 设备现在状态如何？
- 节点 1 最近一次数据是多少？
- 最近 PM2.5 是否异常？
- 今天环境质量怎么样？
- 哪些设备需要维护？

### 交互逻辑

- 发送问题后显示加载状态。
- 支持停止生成。
- 支持复制回答。
- 回答中引用的数据应显示来源时间。
- 模型服务失败时提供明确错误提示。

### 后续自有模型接入

短期：

- 继续使用现有大模型 API。
- 增加 RAG 知识库，提供设备说明、接口说明、告警规则、运维手册。

中期：

- 使用小模型微调问答能力。
- 模型部署到独立 GPU 服务器。
- 当前 2核2G 服务器只负责调用模型服务。

长期：

- 将预测模型结果、告警规则、设备状态作为结构化上下文注入问答系统。

## 阶段 9：用户、权限与系统设置

### 用户功能

- 登录
- 退出登录
- 修改密码
- 用户列表
- 角色管理

### 角色建议

| 角色 | 权限 |
| --- | --- |
| 管理员 | 所有权限 |
| 运维人员 | 查看数据、处理告警、下发控制 |
| 访客 | 只读 |

### 系统设置

- 阈值设置
- 上报间隔默认值
- 告警开关
- 数据保留时间
- 模型服务地址
- 智能问答服务地址

### 交互逻辑

- 高风险操作必须二次确认。
- 权限不足时按钮置灰并提示原因。
- 设置保存后显示操作结果。
- 修改系统设置应记录操作日志。

## 阶段 10：视觉设计规范

### 整体风格

Web 管理系统应采用专业、清晰、稳定的工业物联网后台风格。不要做成营销网站，也不要使用过度装饰。

### 色彩

| 用途 | 颜色 |
| --- | --- |
| 主色 | `#0F5F55` |
| 强调色 | `#0F8F7A` |
| 背景色 | `#EEF7F4` |
| 卡片背景 | `#FFFFFF` |
| 正常 | `#22B87A` |
| 警告 | `#F6B84B` |
| 异常 | `#E15A4F` |
| 文字主色 | `#173B35` |
| 文字弱色 | `#7B8B86` |

### 布局

- 左侧导航宽度建议 220px。
- 顶部栏高度建议 56px 到 64px。
- 页面内边距建议 20px 到 24px。
- 卡片圆角建议 8px。
- 表格行高建议 48px 到 56px。
- 图表卡片高度建议 320px 到 420px。

### 字体

建议使用系统字体：

```css
font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
  "Microsoft YaHei", sans-serif;
```

### 组件设计

1. 指标卡片：

- 显示指标名称、当前值、单位、趋势。
- 正常、警告、异常有明显颜色差异。

2. 状态标签：

- 在线：绿色
- 离线：红色
- 告警：橙色
- 未知：灰色

3. 图表卡片：

- 标题清晰。
- 右上角放时间范围切换。
- 加载中显示骨架屏。

4. 表格：

- 支持筛选、排序、搜索。
- 操作按钮使用文字 + 图标。
- 空状态要有明确说明。

## 阶段 11：优秀交互逻辑

### 1. 加载状态

所有异步请求都要有加载状态：

- 页面首次加载：骨架屏
- 局部刷新：按钮 loading
- 图表加载：图表区域 loading

### 2. 错误处理

错误提示应说明原因和下一步：

- 网络失败：请检查服务器连接
- 接口失败：显示后端返回 message
- 无权限：提示联系管理员
- 无数据：显示空状态

### 3. 自动刷新

Dashboard 可默认自动刷新：

- 默认 10 秒刷新一次
- 页面隐藏时暂停刷新
- 页面恢复时立即刷新
- 用户可以关闭自动刷新

### 4. 防误操作

以下操作必须确认：

- 设置上报间隔
- 清除缓存
- 删除用户
- 重置配置
- 下发控制命令

### 5. 数据一致性

- 切换设备时清空旧图表 loading 状态。
- 请求失败时保留旧数据，不要直接清空页面。
- 最新数据时间必须明显展示。
- 数据单位必须统一。

### 6. 响应式

Web 应至少适配：

- 1366 x 768 笔记本
- 1920 x 1080 桌面
- 平板横屏

移动手机端不是重点，但页面不能完全不可用。

## 阶段 12：部署方案

### 1. 构建前端

```bash
npm run build
```

生成：

```text
dist/
```

### 2. Nginx 部署

```nginx
server {
    listen 80;
    server_name your-domain.com;

    root /var/www/iot-web-admin/dist;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    location /api/device/ {
        proxy_pass http://127.0.0.1:3000;
    }

    location /api/agent/ {
        proxy_pass http://127.0.0.1:3001;
    }

    location /api/prediction/ {
        proxy_pass http://127.0.0.1:3002;
    }
}
```

正式环境建议启用 HTTPS。

### 3. PM2 管理后端

```bash
pm2 start getdata.js --name iot-device-api
pm2 start agent-server.js --name iot-agent-api
pm2 save
```

### 4. 日志

需要查看：

```bash
pm2 logs iot-device-api
pm2 logs iot-agent-api
```

## 阶段 13：2核2G 服务器部署建议

当前服务器配置较低，建议分配如下：

| 服务 | 是否适合部署在当前服务器 |
| --- | --- |
| MQTT | 适合 |
| Node.js 后端 | 适合 |
| MySQL 小规模数据 | 勉强适合 |
| Web 静态页面 | 适合 |
| 轻量预测推理 | 适合 |
| 大模型微调 | 不适合 |
| 大语言模型本地推理 | 不适合 |
| 深度学习训练 | 不适合 |

建议：

- 当前服务器部署 Web、MQTT、数据库、后端接口。
- 预测模型训练放到本地高性能电脑或 GPU 云服务器。
- 问答大模型部署放到独立 GPU 服务，当前服务器只调用模型接口。
- 预测模型若较轻，可导出为 `onnx` 或普通 Python 服务部署到当前服务器。

## 阶段 14：推荐开发顺序

1. 搭建 Web 项目框架。
2. 做登录页和后台布局。
3. 封装 API 层。
4. 做 Dashboard 首页。
5. 做设备管理页。
6. 做历史数据页和图表。
7. 做告警管理页。
8. 做预测模型页面，先接 mock 数据。
9. 开发预测模型后端接口。
10. 接入真实预测结果。
11. 做智能问答页。
12. 接入现有 `/api/agent/chat`。
13. 后续替换为自有模型或 RAG 服务。
14. 做用户权限和系统设置。
15. 部署到服务器并进行压力测试。

## 阶段 15：每个阶段的交付物

| 阶段 | 交付物 |
| --- | --- |
| 框架阶段 | 可登录、可切换页面的 Web 后台 |
| API 阶段 | 统一 API 封装和错误处理 |
| Dashboard 阶段 | 实时监控首页 |
| 设备阶段 | 设备列表和详情 |
| 历史阶段 | 历史数据表格与趋势图 |
| 告警阶段 | 告警列表和处理流程 |
| 预测阶段 | 预测结果页面和模型接口 |
| 智能问答阶段 | Web 版智能助手 |
| 权限阶段 | 用户登录、角色权限 |
| 部署阶段 | Nginx + PM2 上线 |

## 最终目标

完成后的 Web 管理系统应具备：

- 比小程序更完整的数据查看能力。
- 更适合电脑端长期监控的大屏式 Dashboard。
- 更强的历史数据分析和图表能力。
- 可扩展的预测模型展示入口。
- 可扩展的智能问答入口。
- 用户登录和权限控制。
- 可部署、可维护、可继续扩展的工程结构。
