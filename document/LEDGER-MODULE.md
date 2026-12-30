# 设备台账（站点 / 网关 / 设备）上线手册

> 适用现状拓扑：**1 个站点 + 1 个 LoRa 网关 + 7 个 LoRa 节点**，
> 另外 **环境监测站 `NBIOT_BC26`（dust）为 NB-IoT 直连，独立于网关**。
> 设备 ID 沿用现有数据表的 ID（`NBIOT_BC26`、`node_1`~`node_7`），不改历史数据。
> 目标：让系统知道"设备是哪台、装在哪、属于哪个站点/网关、上报周期、责任人、保修/电池日期"。

---

## 0. 本次改动文件

| 文件 | 类型 | 说明 |
|---|---|---|
| `iot-backend/sql/ledger.sql` | 新增 | 建 `sites`、`gateways`、`devices` 三张表 + 视图 `v_device_ledger` + 初始数据（1 站点、1 网关、`NBIOT_BC26`、`node_1`~`node_7`） |
| `iot-backend/agent-server.js` | 修改 | 新增台账接口（读取 + 编辑设备） |
| `iot-web-admin/app.js` | 修改 | 设备管理页新增「设备台账」表格 + 编辑弹窗 |
| `iot-web-admin/styles.css` | 修改 | 台账编辑弹窗的表单样式 |

新增接口（需登录，需 `Authorization: Bearer <token>`）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/agent/ledger` | 返回 `{sites, gateways, devices}`（devices 带 `site_name` / `gateway_name`） |
| PUT | `/api/agent/ledger/devices/:id` | 保存单台设备的台账字段 |

校验规则：

- `dust` 类型设备**强制 `gateway_id = NULL`**（NB-IoT 直连）；
- `lora` 节点**必须关联一个存在的网关**；
- `expected_interval_seconds` 必须在 10～86400 秒之间；
- `site_id` / `gateway_id` 必须指向已存在的记录；
- 日期字段留空 = NULL，否则必须是 `YYYY-MM-DD`。

---

## 1. 表结构与关系

```
sites (站点)
  └──< gateways (网关, site_id 外键)
          └──< devices (LoRa 节点, gateway_id 外键)
  └────< devices (NB-IoT 环境监测站, gateway_id 为 NULL)
```

- `devices.id` 是主键，字符串类型，直接等于 `device_lora.node_id` / `device_dust.device_id`。
- `devices.type` 为 `dust` 或 `lora`；
- `devices.install_position`、`owner`、`contact`、`install_date`、`warranty_until`、
  `battery_replaced_at`、`note`、`enabled` 等为台账字段；
- 视图 `v_device_ledger` 把设备、站点名、网关名拼好，方便 SQL 直接查。

初始数据（脚本自动写入，不覆盖已有）：

| 设备 ID | 名称 | 类型 | 站点 | 网关 |
|---|---|---|---|---|
| `NBIOT_BC26` | 环境监测站 | dust | 默认站点 | **无（NB-IoT 直连）** |
| `node_1` ~ `node_7` | LoRa 节点 1～7 | lora | 默认站点 | 4G 网关（LoRa） |

> 初始网关名、站点名、安装位置都是占位值，部署后在网页上（或 SQL）改成你的真实信息。

---

## 2. 部署步骤

> 顺序固定：**先备份，再上传**。

### 2.1 备份（服务器，先做）

```bash
cd /opt/iot-backend
STAMP=$(date +%F-%H%M)
echo "本次备份后缀: $STAMP"
cp -a agent-server.js "agent-server.js.bak.$STAMP"
cp -a /var/www/iot-web-admin/app.js "/var/www/iot-web-admin/app.js.bak.$STAMP"
cp -a /var/www/iot-web-admin/styles.css "/var/www/iot-web-admin/styles.css.bak.$STAMP"
```

### 2.2 上传（Windows）

```powershell
scp iot-backend\agent-server.js root@<YOUR_SERVER_IP>:/opt/iot-backend/
scp iot-backend\sql\ledger.sql root@<YOUR_SERVER_IP>:/opt/iot-backend/sql/
scp iot-web-admin\app.js iot-web-admin\styles.css root@<YOUR_SERVER_IP>:/var/www/iot-web-admin/
```

### 2.3 建表 + 初始数据（服务器）

```bash
cd /opt/iot-backend
mysql -u iotuser -p iot_data < sql/ledger.sql
```

执行完会输出 8 行（1 dust + 7 lora），确认：
- `NBIOT_BC26` 的 `gateway_id` 为 `NULL`、`comm_type = NB-IoT`；
- 7 个 `node_x` 的 `gateway_id` 都指向同一个网关、`comm_type = LoRa`。

### 2.4 重启（服务器）

```bash
systemctl restart iot-agent
```

（没有改 MCP、扫描器、nginx，不需要重启它们；如果 `getdata.js` 也无关。）

### 2.5 浏览器强刷

`Ctrl + F5` 打开后台，进入「设备管理」，页面下方出现「设备台账」表格。

---

## 3. 网页上怎么用

进入 **设备管理**：

1. 上半部分仍是原来的实时状态表（在线/离线、PM2.5、温湿度）。
2. 下半部分新增 **设备台账**，列为：设备、类型、站点、网关、安装位置、上报周期、责任人、状态、操作。
   - dust 行在「网关」列显示 **NB-IoT 直连（无网关）**；
   - LoRa 节点显示所属网关名称。
3. 点某行的「编辑」，弹窗可修改：
   - 设备名称、所属站点、所属网关（dust 不可选网关）、安装位置、上报周期（秒）；
   - 责任人、联系电话、安装日期、保修到期、电池更换日期、启用状态、备注。
4. 保存后立即刷新台账；校验失败（如 LoRa 节点没选网关、周期 < 10 秒）会弹出原因。

> 站点名称、地址、负责人、网关型号/序列号/IMEI 目前可在 SQL 中修改（`sites`、`gateways` 表）；
> 网页本期只开放设备行的编辑，站点/网关的编辑可后续再补。

---

## 4. 验证

### 4.1 SQL 验证

```bash
mysql -u iotuser -p iot_data <<'SQL'
SELECT * FROM v_device_ledger ORDER BY type, id;
SELECT s.name AS site, COUNT(d.id) AS devices
FROM sites s LEFT JOIN devices d ON d.site_id = s.id GROUP BY s.id;
SQL
```

预期：1 个站点、1 个网关、8 台设备（7 个 lora + 1 个 dust）。

### 4.2 接口验证

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:3001/api/agent/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"你的用户名","password":"你的密码"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')

curl -s http://127.0.0.1:3001/api/agent/ledger \
  -H "Authorization: Bearer $TOKEN" | python3 -m json.tool | head -40
```

预期 `devices` 有 8 条，`NBIOT_BC26` 的 `gateway_id` 为 `null`，`node_x` 的 `gateway_id` 为同一常量。

### 4.3 改一条保存

在网页上把 `node_1` 的「安装位置」改一下并保存，刷新后应保持；
再执行 SQL 确认：

```sql
SELECT id, install_position, expected_interval_seconds FROM devices WHERE id = 'node_1';
```

---

## 5. 回滚

代码回滚（`STAMP` 换成 2.1 记录的备份后缀）：

```bash
cd /opt/iot-backend
cp -a "agent-server.js.bak.$STAMP" agent-server.js
cp -a "/var/www/iot-web-admin/app.js.bak.$STAMP" /var/www/iot-web-admin/app.js
cp -a "/var/www/iot-web-admin/styles.css.bak.$STAMP" /var/www/iot-web-admin/styles.css
systemctl restart iot-agent
```

表可保留（旧代码不读它们）；若要彻底删除：

```sql
DROP VIEW IF EXISTS v_device_ledger;
DROP TABLE IF EXISTS devices, gateways, sites;
```

> 删除前注意外键顺序：先删 `devices`，再删 `gateways`，最后 `sites`。
> **不要**删除 `alert_*` 或 `device_dust` / `device_lora` 里的历史数据。

---

## 6. 后续可扩展（本期未做）

- 用 `devices.expected_interval_seconds` 计算每台设备自己的离线阈值
  （现在是全局 `ONLINE_MINUTES=30`，规则里的 `offline` 阈值单位是分钟）；
- 告警列表/邮件中显示「站点 · 位置」；
- 按站点筛选设备、报表按站点汇总；
- 站点/网关的网页新增与编辑（现在只有设备行可编辑）；
- 控制类工具审计引用站点/设备责任人。
