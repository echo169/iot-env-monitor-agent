# 告警模块上线手册（含登录凭证改造）

> 本文是**操作手册**：照着从上往下做即可。每一步都给了可直接复制的命令，并标明「在哪里执行」。
> 涉及的三类位置：**你的 Windows**、**服务器 SSH**、**浏览器**。

---

## 0. 这次改了什么

| 文件 | 类型 | 说明 |
|---|---|---|
| `iot-backend/sql/alerts.sql` | 新增 | 4 张表 + 6 条默认规则 |
| `iot-backend/alert-engine.js` | 新增 | 告警判定核心：求值、去重、自动恢复 |
| `iot-backend/alert-scanner.js` | 新增 | 常驻扫描进程，默认每 60 秒一轮 |
| `iot-backend/agent-server.js` | 修改 | 新增登录鉴权 + 告警/规则接口 |
| `iot-backend/scripts/hash-password.js` | 新增 | 生成密码哈希与令牌密钥 |
| `iot-backend/.env.example` | 修改 | 增加管理员与扫描器配置项 |
| `iot-backend/package.json` | 修改 | 增加 `npm run scan` |
| `iot-web-admin/app.js` | 修改 | 登录改调后端、告警页改读接口、确认/恢复 |
| `iot-web-admin/index.html` | 修改 | 去掉预填的演示密码 |

新增接口（都挂在 `/api/agent/` 下，**nginx 不用改**）：

| 方法 | 路径 | 鉴权 | 作用 |
|---|---|---|---|
| POST | `/api/agent/auth/login` | 否 | 用账号密码换 token |
| GET | `/api/agent/auth/check` | 是 | 校验 token 是否有效 |
| GET | `/api/agent/alerts` | 是 | 告警列表（status/level/device/limit/offset） |
| GET | `/api/agent/alerts/stats` | 是 | 未确认/已确认/今日新增恢复统计 |
| POST | `/api/agent/alerts/:id/ack` | 是 | 确认处理（记录处理人、时间、备注） |
| POST | `/api/agent/alerts/:id/resolve` | 是 | 手动恢复（释放去重键） |
| POST | `/api/agent/alerts/scan` | 是 | 立即触发一轮扫描（调试用） |
| GET/POST/PUT/DELETE | `/api/agent/alert-rules[...]` | 是 | 规则增删改查 |

---

## 1. 先回答：登录凭证应该改成什么样

### 1.1 现在的做法为什么不行

- 账号密码**写死在前端** `app.js`：`username==='admin' && password==='admin123'`。
  任何人打开网页源码就能看到，等于没有密码。
- 登录成功后只往 `localStorage` 写了一个**固定字符串**，伪造它就能进入后台。
- 所以「用服务器地址就能登录」是必然结果，不是配置问题。

### 1.2 改造后的形态

| 项目 | 改造前 | 改造后 |
|---|---|---|
| 密码存放 | 前端 JS 明文 | 服务器 `.env` 里的 **scrypt 哈希**（前端拿不到） |
| 校验位置 | 浏览器 | 后端 `/api/agent/auth/login` |
| 登录凭证 | 固定字符串 | **HMAC 签名的 token**，默认 12 小时过期 |
| 接口保护 | 无 | 告警/规则接口全部校验 `Authorization: Bearer <token>` |
| 防爆破 | 无 | 同一 IP 5 分钟内失败 5 次锁定 |
| 退出登录 | 仅清本地 | 清 token；服务端 token 到期自动失效 |

### 1.3 凭证怎么定（建议照做）

1. **用户名不要用 `admin`**。改成只有你知道的字符串，例如 `hhy_ops`。
2. **密码 16 位以上随机**，大小写字母 + 数字 + 符号，不要与其他系统共用。
   生成方法（任选）：
   - 服务器上：`openssl rand -base64 18`
   - 或自己构造一句 5～6 个词的长口令
3. **只把哈希写进服务器 `.env`**，`.env` 权限保持 `600`。
4. **配 HTTPS 之后再用**：现在网页走 HTTP，token 在链路上是明文；
   在拿到域名和证书之前，建议只在内网/自己电脑上访问。
5. 后续可以再加：IP 白名单（nginx `allow/deny`）、双人复核、操作审计（本轮已记录确认人与时间）。

> 注意：改完密码后，浏览器里旧的登录状态会失效，所有人需要重新登录一次。

---

## 2. 服务器准备（SSH 登录服务器后执行）

### 2.1 备份

```bash
cd /opt/iot-backend
cp -a agent-server.js agent-server.js.bak.$(date +%F)
cp -a .env .env.bak.$(date +%F)
cp -a /var/www/iot-web-admin/app.js /var/www/iot-web-admin/app.js.bak.$(date +%F)
cp -a /var/www/iot-web-admin/index.html /var/www/iot-web-admin/index.html.bak.$(date +%F)
ls -l *.bak.$(date +%F)
```

### 2.2 建目录并建表

先把上传目录建好（下一步要往里传文件）：

```bash
mkdir -p /opt/iot-backend/sql /opt/iot-backend/scripts
```

上传完成后再建表（见 2.4）。表结构是可重复执行的（`CREATE TABLE IF NOT EXISTS`），
默认规则也做了防重复插入，重复跑不会产生多余数据。

### 2.3 生成登录凭证

```bash
cd /opt/iot-backend
read -s -p "新密码（输入时不显示）: " PWD1; echo
printf '%s' "$PWD1" | node scripts/hash-password.js
unset PWD1
```

> 不要把密码直接写在命令行参数里（`node scripts/hash-password.js "密码"`），
> 那样会留在 `~/.bash_history`，也可能被 `ps` 看到。上面的写法不会。
> 这个脚本只往屏幕打印，**不会修改任何文件**；`.env` 需要你自己追加。

会输出两行，形如：

```
ADMIN_PASSWORD_HASH=9f3a...:6c21...
ADMIN_TOKEN_SECRET=4d8e...
```

把这两行**原样**追加到 `.env`（同时设置用户名）：

```bash
vi /opt/iot-backend/.env
```

在文件末尾添加（**不要加引号、不要写行尾注释**，systemd 会把注释当成值的一部分）：

```ini
ADMIN_USER=你的用户名
ADMIN_PASSWORD_HASH=粘贴上面第一行等号后的内容
ADMIN_TOKEN_SECRET=粘贴上面第二行等号后的内容
ADMIN_TOKEN_TTL=43200
SCAN_INTERVAL_MS=60000
```

保存后确认：

```bash
chmod 600 /opt/iot-backend/.env
grep -E '^(ADMIN_USER|ADMIN_TOKEN_TTL|SCAN_INTERVAL_MS)=' /opt/iot-backend/.env
grep -c '^ADMIN_PASSWORD_HASH=..*:' /opt/iot-backend/.env   # 应为 1
```

---

## 3. 上传文件（在**你的 Windows** 上执行）

先建好服务器目录（若 2.2 已执行可跳过）：

```bash
ssh root@<YOUR_SERVER_IP> "mkdir -p /opt/iot-backend/sql /opt/iot-backend/scripts"
```

上传后端：

```powershell
scp iot-backend\agent-server.js iot-backend\alert-engine.js iot-backend\alert-scanner.js iot-backend\.env.example root@<YOUR_SERVER_IP>:/opt/iot-backend/
scp iot-backend\sql\alerts.sql root@<YOUR_SERVER_IP>:/opt/iot-backend/sql/
scp iot-backend\scripts\hash-password.js root@<YOUR_SERVER_IP>:/opt/iot-backend/scripts/
```

上传网页：

```powershell
scp iot-web-admin\app.js iot-web-admin\index.html root@<YOUR_SERVER_IP>:/var/www/iot-web-admin/
```

---

## 4. 建表并检查（服务器 SSH）

```bash
cd /opt/iot-backend
mysql -u iotuser -p iot_data < sql/alerts.sql
# 注意：notify_channels 不以 alert 开头，只 LIKE 'alert%' 会漏看它
mysql -u iotuser -p iot_data -e "SHOW TABLES LIKE 'alert%'; SHOW TABLES LIKE 'notify%';"
mysql -u iotuser -p iot_data -e "SELECT id,name,device_id,metric,threshold,level FROM alert_rules ORDER BY id;"
```

预期：4 张表（`alert_rules`、`alerts`、`notify_channels`、`alert_notifications`），
6 条规则（离线 30 分钟、PM2.5 75、PM10 150、CO₂ 1000、甲醛 80、TVOC 600）。

> 如果只看到 3 张、缺 `notify_channels`：重跑一次 `mysql -u iotuser -p iot_data < sql/alerts.sql` 即可。
> 脚本是幂等的（`CREATE TABLE IF NOT EXISTS` + `WHERE NOT EXISTS`），重复执行不会产生重复规则。

---

## 5. 重启智能体服务

```bash
systemctl restart iot-agent
sleep 2
curl -s http://127.0.0.1:3001/health | python3 -m json.tool | grep -E 'auth_configured|build'
```

`auth_configured` 必须是 `true`。如果是 `false`，说明 `.env` 里哈希或密钥没读到，
检查 2.3 的两行是否完整、是否被行尾注释污染。

> 如果你用 pm2 而不是 systemd：`pm2 restart iot-agent && pm2 logs iot-agent --lines 20`。

---

## 6. 新增扫描器常驻服务

创建服务文件（**整段复制**，注意 `EOF` 必须顶格）：

```bash
cat > /etc/systemd/system/iot-alert-scanner.service <<'EOF'
[Unit]
Description=IoT alert scanner (rule engine)
After=network.target mysql.service

[Service]
Type=simple
WorkingDirectory=/opt/iot-backend
EnvironmentFile=/opt/iot-backend/.env
ExecStart=/usr/bin/node /opt/iot-backend/alert-scanner.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
```

启用并查看日志：

```bash
systemctl daemon-reload
systemctl enable --now iot-alert-scanner
systemctl status iot-alert-scanner --no-pager
journalctl -u iot-alert-scanner -n 30 --no-pager
```

启动日志应包含：

```
[scan] 告警扫描已启动，间隔 60000ms
```

之后只有「有新增/恢复/错误」时才会打印统计行，避免刷屏。

---

## 7. 验证（三项都要过）

### 7.1 登录接口

```bash
curl -s -X POST http://127.0.0.1:3001/api/agent/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"你的用户名","password":"你的新密码"}'
```

预期返回 `{"status":"ok","token":"...","expires_at":...}`。

把 token 存成变量备用：

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:3001/api/agent/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"你的用户名","password":"你的新密码"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
echo $TOKEN
```

### 7.2 告警接口

```bash
curl -s http://127.0.0.1:3001/api/agent/alerts/stats -H "Authorization: Bearer $TOKEN" | python3 -m json.tool
curl -s -X POST http://127.0.0.1:3001/api/agent/alerts/scan -H "Authorization: Bearer $TOKEN" | python3 -m json.tool
```

`scan` 的返回里有 `opened / updated / resolved / devices` 计数。

### 7.3 造一条真实告警（可选，验证闭环）

把 PM2.5 阈值临时改成 1，等一轮扫描后应出现告警，再改回 75：

```bash
mysql -u iotuser -p iot_data -e "UPDATE alert_rules SET threshold=1 WHERE metric='pm25' AND device_id='*';"
sleep 70
curl -s "http://127.0.0.1:3001/api/agent/alerts?status=open" -H "Authorization: Bearer $TOKEN" | python3 -m json.tool | head -40
mysql -u iotuser -p iot_data -e "UPDATE alert_rules SET threshold=75 WHERE metric='pm25' AND device_id='*';"
```

恢复阈值后，下一轮扫描会自动把这条告警置为 `resolved`。

### 7.4 网页

1. 浏览器打开 `http://<YOUR_SERVER_IP>/`，按 `Ctrl+F5` 强刷（避免旧 `app.js` 缓存）。
2. 用**新用户名和新密码**登录（旧的 admin/admin123 已失效）。
3. 侧边栏「告警中心」应显示统计卡与列表；点「立即扫描」能立即刷新。
4. 点「确认处理」→ 状态变「已确认」，记录处理人与时间；点「手动恢复」→ 变「已恢复」。
5. 顶部角标数字 = 未恢复告警数。

---

## 8. 日常维护

### 8.1 改阈值 / 加规则

两个办法，效果一样：

- 网页接口（需 token）：

```bash
curl -s -X PUT http://127.0.0.1:3001/api/agent/alert-rules/2 \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"PM2.5 超标","device_id":"*","metric":"pm25","operator":"gt","threshold":50,"level":"warn","duration_sec":300,"remind_minutes":360,"notify":1,"enabled":1}'
```

- 或者直接 SQL：

```sql
UPDATE alert_rules SET threshold = 50 WHERE id = 2;
```

`duration_sec=300` 表示「连续 5 分钟超标才告警」，用于压制瞬时抖动。
注意：这个计时状态保存在扫描器内存里，**重启扫描器会重新计时**。

### 8.2 改登录密码

```bash
cd /opt/iot-backend
read -s -p "新的密码: " PWD1; echo
printf '%s' "$PWD1" | node scripts/hash-password.js
unset PWD1
# 把输出的 ADMIN_PASSWORD_HASH 覆盖掉 .env 里旧的那行
# 建议同时替换 ADMIN_TOKEN_SECRET（会让所有已登录会话立即失效）
systemctl restart iot-agent
```

### 8.3 看日志

```bash
journalctl -u iot-alert-scanner -n 50 --no-pager    # 扫描结果
journalctl -u iot-agent -n 50 --no-pager            # 接口与登录
grep '告警' /var/log/...                            # 若你另配了日志文件
```

---

## 9. 回滚

代码回滚：

```bash
cd /opt/iot-backend
cp -a agent-server.js.bak.$(date +%F) agent-server.js
cp -a /var/www/iot-web-admin/app.js.bak.$(date +%F) /var/www/iot-web-admin/app.js
cp -a /var/www/iot-web-admin/index.html.bak.$(date +%F) /var/www/iot-web-admin/index.html
cp -a .env.bak.$(date +%F) .env
systemctl disable --now iot-alert-scanner
systemctl restart iot-agent
```

数据表回滚（会丢告警历史，确认后再执行）：

```sql
DROP TABLE IF EXISTS alert_notifications, notify_channels, alerts, alert_rules;
```

---

## 10. 已知限制

1. ~~邮件推送还没接~~ **已接入（见第 11 节）**：一封汇总邮件包含全部未恢复告警，
   每天最多 3 封，未处理不重复发送。
2. **`duration_sec` 的计时在内存里**，扫描器重启会重新计时；如果要严格，需要把
   「首次命中时间」落库。
3. **登录限流依赖 `req.ip`**，经 nginx 反代后拿到的都是 `127.0.0.1`。
   要按真实客户端限流，需要 nginx 传 `X-Forwarded-For` 并在 express 里设 `trust proxy`。
4. **网页是 HTTP**，token 在链路上明文。拿到域名和证书后应尽快切 HTTPS。
5. **扫描器只应运行一个实例**（多开会重复扫描；`dedupe_key` 唯一索引能防止重复建告警，
   但会浪费资源）。

---

# 第二部分：邮件通知与收尾改造（v2）

> 本部分在 v1 已上线的基础上继续。若你还没做过 v1，请先完成第 1～8 节。

## 11. 这次改了什么

| 文件 | 类型 | 说明 |
|---|---|---|
| `iot-backend/alert-notify.js` | 新增 | 汇总邮件：组信、每日上限、已通知判定、发送日志 |
| `iot-backend/agent-server.js` | 修改 | 收件人 CRUD、通知状态、手动发信接口；**确认后释放去重键** |
| `iot-backend/alert-scanner.js` | 修改 | 每轮扫描后尝试发送汇总邮件（失败自动下轮重试） |
| `iot-backend/package.json` | 修改 | 新增依赖 `nodemailer` |
| `iot-backend/sql/alerts-v2.sql` | 新增 | 补建 `notify_channels`、通知类型加 `digest` |
| `iot-web-admin/app.js` | 修改 | 邮件通知面板、确认/恢复/筛选事件委托、离线按天显示 |

行为约定（就是你要的规则）：

1. **一封邮件包含当前所有未恢复告警**，不是一条告警一封。
2. **每天最多 3 封**（`ALERT_EMAIL_MAX_PER_DAY`，默认 3），超出直接跳过。
3. **两次自动发送至少间隔 30 分钟**（`ALERT_EMAIL_MIN_INTERVAL_MIN`）：
   避免几分钟内把当天 3 封额度用完。手动点「发一封汇总」不受此限制，但仍受每日上限约束。
4. **告警要持续 3 分钟才发信**（`ALERT_EMAIL_GRACE_MIN`）：
   滤掉单个数据点抖动造成的误报；扫描器每分钟重试，满 3 分钟后自动发。
5. **未处理不重复发送**：同一批告警通知过且仍处于未处理状态时，不会再发；
   只有出现新告警（或你手动点「发一封汇总」）才会再发。
6. **确认后有 10 分钟冷却**（`ALERT_ACK_COOLDOWN_MIN`）：
   点「确认处理」会把该条从去重集合里释放，但在冷却期内**不会**立刻重建；
   冷却期过后若设备仍异常，才会生成新告警并（在上限与间隔允许时）发信。
7. **离线时长按天显示**：≥1 天显示「N.N天」，≥30 天显示「30天以上」，
   不足 1 天显示小时。

时间线示例（默认参数）：

```
09:00:00  PM2.5 首次超标        → 扫描器写入 open，但未满 3 分钟，先不发信
09:01:00  仍在超标               → 宽限期未到，跳过
09:03:00  仍持续超标             → 满足宽限，发第 1 封
09:05:00  值班员点「确认处理」    → 进入 10 分钟冷却，期间不重建
09:15:00  冷却结束，仍超标       → 重建新告警；但距上次发信仅 12 分钟 < 30，跳过
09:33:00  仍在超标               → 距上次 30 分钟，发第 2 封
```

## 12. 服务器准备

> **执行顺序（照这个来）：**
>
> ```
> 12.1 备份  →  13 上传  →  12.2 装依赖  →  12.3 建表  →  12.4 改 .env  →  14 重启  →  16 验证
> ```
>
> 为什么备份必须在前：备份是 `cp 当前文件 → .bak`。先上传的话，`.bak` 里存的是新代码，
> 出问题时"回滚"回去仍是坏的那份。
>
> 为什么装依赖必须在上传后：`npm install` 读的是**服务器上**的 `package.json`。
> 先装只会按旧依赖集安装，`nodemailer` 不会进来。

### 12.1 备份（必须在第 13 节上传之前执行）

```bash
cd /opt/iot-backend
STAMP=$(date +%F-%H%M)          # 精确到分钟，重复执行不会互相覆盖
echo "本次备份后缀: $STAMP"

# 本轮会改动的后端文件；不存在的文件跳过即可
for f in agent-server.js alert-scanner.js alert-engine.js alert-notify.js package.json; do
  [ -f "$f" ] && cp -a "$f" "$f.bak.$STAMP"
done
cp -a .env ".env.bak.$STAMP"
cp -a /var/www/iot-web-admin/app.js "/var/www/iot-web-admin/app.js.bak.$STAMP"

# 确认备份产生了旧版本（大小应与原文件一致）
ls -l *.bak.$STAMP /var/www/iot-web-admin/*.bak.$STAMP
```

> - 用 `[ -f ]` 判断：`alert-notify.js` 如果是第一次部署，服务器上还没有这个文件，
>   循环会自动跳过，不会报错。
> - **后缀带时分**（`2026-12-09-1904`）。如果只用日期，同一天跑第二次备份会
>   **静默覆盖**第一次的 `.bak`——若那时已经上传过新代码，旧版本就永久丢了。

### 12.2 安装依赖（上传之后执行）

```bash
cd /opt/iot-backend
npm install nodemailer --no-audit --no-fund
node -e "console.log('nodemailer', require('nodemailer/package.json').version)"
```

### 12.3 建表增量（上传之后执行）

```bash
cd /opt/iot-backend
mysql -u iotuser -p iot_data < sql/alerts-v2.sql
mysql -u iotuser -p iot_data -e "SHOW TABLES LIKE 'notify%'; SELECT COUNT(*) AS recipients FROM notify_channels;"
```

> 这个脚本会补建 `notify_channels`（之前若只有 3 张表，就是缺它），
> 并把 `alert_notifications.kind` 扩展出 `digest` 类型。可重复执行。

### 12.4 配置 SMTP（上传之后执行）

编辑 `.env`（**不要加引号、不要写行尾注释**）：

```ini
SMTP_HOST=smtp.qq.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=your@qq.com
SMTP_PASS=邮箱授权码
SMTP_FROM=your@qq.com
ALERT_EMAIL_MAX_PER_DAY=3
# 两次自动发送的最小间隔（分钟）
ALERT_EMAIL_MIN_INTERVAL_MIN=30
# 告警持续多少分钟才发信（防抖动）
ALERT_EMAIL_GRACE_MIN=3
# 确认后多少分钟内不重建同一告警
ALERT_ACK_COOLDOWN_MIN=10
```

三个时间参数的取舍：

| 参数 | 调大 | 调小 |
|---|---|---|
| `ALERT_EMAIL_MIN_INTERVAL_MIN` | 更省额度，但异常多时通知更迟 | 更及时，但可能几分钟内用完 3 封 |
| `ALERT_EMAIL_GRACE_MIN` | 误报更少 | 首次通知更及时 |
| `ALERT_ACK_COOLDOWN_MIN` | 确认后更安静 | 确认后更快重新提醒 |

设为 `0` 即关闭对应控制（宽限期为 0 表示"出现即发"）。

要点：

- **阿里云默认封 25 端口**，必须用 `465`（SSL）或 `587`（STARTTLS），不要用 25。
- QQ/163 邮箱的 `SMTP_PASS` 是**授权码**，不是登录密码；在邮箱设置里开启 SMTP 后获取。
- `SMTP_FROM` 必须与 `SMTP_USER` 一致，否则容易被判为伪造发件人进垃圾箱。
- 改完执行 `chmod 600 .env`。

## 13. 上传文件（在你的 Windows 上执行）

```powershell
scp iot-backend\agent-server.js iot-backend\alert-scanner.js iot-backend\alert-notify.js iot-backend\package.json iot-backend\.env.example root@<YOUR_SERVER_IP>:/opt/iot-backend/
scp iot-backend\sql\alerts-v2.sql root@<YOUR_SERVER_IP>:/opt/iot-backend/sql/
scp iot-web-admin\app.js root@<YOUR_SERVER_IP>:/var/www/iot-web-admin/
```

> `package.json` 改了依赖，服务器上务必再跑一次 `npm install nodemailer`（见 12.2），
> 否则发信会提示「服务器未安装 nodemailer」。
>
> **上传完成后回到 12.2 继续**：装依赖 → 12.3 建表 → 12.4 改 `.env` → 第 14 节重启。

## 14. 重启服务

```bash
systemctl restart iot-agent
systemctl restart iot-alert-scanner
sleep 2
curl -s http://127.0.0.1:3001/health | python3 -m json.tool | grep -E 'auth_configured|smtp_configured'
```

`auth_configured` 与 `smtp_configured` 都应为 `true`。
（`smtp_configured` 只看 `.env` 是否有四个必填项，不代表一定能连通，连通性用下面的手动发信验证。）

## 15. 网页操作

1. 浏览器打开后台，`Ctrl+F5` 强刷（`app.js` 有缓存），用新账号登录。
2. 进入「告警中心」，页面上方会出现 **邮件通知** 面板：
   - 显示 `SMTP：已配置 / 未配置`、`今日已发 X/3 封`；
   - 在「新增收件人」里填邮箱 → 点「添加」；
   - 已有收件人可点「删除」；
   - 点「发一封汇总」会立即触发一次发送（仍受每日 3 封上限约束）。
3. 告警卡片上的「确认处理」「手动恢复」「立即扫描」「筛选标签」都应正常响应。
   （之前点击无反应，是因为 `afterRender` 被重复定义、最后一份没有绑定告警按钮；
   本次改成事件委托，不再依赖绑定顺序。）

## 16. 验证

### 16.1 手动发一封

网页上点「发一封汇总」，或在服务器执行：

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:3001/api/agent/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"你的用户名","password":"你的密码"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')

curl -s -X POST http://127.0.0.1:3001/api/agent/alerts/notify \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"force":true}' | python3 -m json.tool
```

返回 `{"sent": true, "count": N, ...}` 即成功；失败会给出具体原因（未配置/无收件人/上限/发送失败）。

### 16.2 看发送记录

```bash
mysql -u iotuser -p iot_data -e \
  "SELECT id,kind,status,error,created_at FROM alert_notifications ORDER BY id DESC LIMIT 5;"
```

每天最多 3 条 `kind='digest' AND status='sent'`。

### 16.3 验证「未处理不重复」

观察扫描器日志：第一轮发信后，后续每轮会因「已通知过」而跳过（这类日志被过滤，不会刷屏）。

手动点「发一封汇总」带 `force:true`，会忽略「已通知过」和「最小间隔」两项判断，
但仍受每日 3 封上限约束——这样部署时能立刻验证 SMTP 连通性。

### 16.4 验证「确认后重新告警」

1. 造一条告警（把某规则阈值临时改小，等一轮扫描）；
2. 网页点「确认处理」→ 该条变为「已确认」；
3. 紧接着的 10 分钟内（`ALERT_ACK_COOLDOWN_MIN`）**不会**重建新告警；
4. 冷却结束后若条件仍成立，才会出现新的未确认告警；
5. 是否发信还要同时满足：距上次发送 ≥ `ALERT_EMAIL_MIN_INTERVAL_MIN`、当日未满 3 封。

想快速验证冷却，可临时把 `ALERT_ACK_COOLDOWN_MIN=1` 后重启扫描器。

## 17. 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| 提示「SMTP 未配置」 | `.env` 四个必填项缺一 | 补齐 `SMTP_HOST/PORT/USER/PASS/FROM` 后重启 `iot-agent` 与扫描器 |
| 提示「服务器未安装 nodemailer」 | 依赖没装 | `cd /opt/iot-backend && npm install nodemailer` |
| 提示「发送失败 ... timeout」 | 端口被封锁 / 网络不通 | 换 465/587，检查安全组出方向 |
| 收件箱没有 | 进了垃圾箱或 `SMTP_FROM` ≠ `SMTP_USER` | 检查垃圾箱，统一发件人 |
| 提示「今日已达上限 3 封」 | 正常保护 | 次日自动恢复，或临时调大 `ALERT_EMAIL_MAX_PER_DAY` |
| 提示「距离上次发送不足 30 分钟」 | 最小间隔保护 | 正常；急可手动点「发一封汇总」 |
| 提示「新告警出现不足 3 分钟」 | 宽限期保护 | 正常；持续存在会自动补发 |
| 日志刷「这些告警已通知过」 | 正常抑制 | 无需处理 |

日志位置：

```bash
journalctl -u iot-alert-scanner -n 50 --no-pager | grep -E '邮件|scan'
```

## 18. 回滚（v2 部分）

先看有哪些备份，挑一个**上传之前**的时间点（后缀是 `日期-时分`，越小越早）：

```bash
cd /opt/iot-backend
ls -lt *.bak.* | head -10
ls -lt /var/www/iot-web-admin/*.bak.* | head -5
```

选定后缀（例如 `2026-12-09-1904`）后恢复：

```bash
cd /opt/iot-backend
STAMP=2026-12-09-1904        # 换成你选的那个
for f in agent-server.js alert-scanner.js alert-engine.js alert-notify.js package.json; do
  [ -f "$f.bak.$STAMP" ] && cp -a "$f.bak.$STAMP" "$f"
done
[ -f ".env.bak.$STAMP" ] && cp -a ".env.bak.$STAMP" .env
[ -f "/var/www/iot-web-admin/app.js.bak.$STAMP" ] && cp -a "/var/www/iot-web-admin/app.js.bak.$STAMP" /var/www/iot-web-admin/app.js
systemctl restart iot-agent iot-alert-scanner
```

> 只回滚代码即可；`notify_channels` 表留着不影响旧逻辑，`kind` 多出的 `digest` 值也无害。
> 回滚后 `node_modules` 里的 `nodemailer` 留着也没事（旧代码不 require 它）。

---

# 第三部分：邮件开关与告警页布局优化（v3）

## 19. 本次改动

| 文件 | 类型 | 说明 |
|---|---|---|
| `iot-backend/alert-notify.js` | 修改 | 新增 `alert_settings` 读写（`isEmailEnabled` / `setEmailEnabled`）；发信前先查总开关 |
| `iot-backend/agent-server.js` | 修改 | 新增 `POST /api/agent/notify-settings`；`GET /api/agent/notify-status` 返回 `email_enabled` |
| `iot-backend/alert-scanner.js` | 修改 | 关闭时不刷日志 |
| `iot-backend/sql/alerts-v3.sql` | 新增 | `alert_settings` 表，默认开启 |
| `iot-web-admin/app.js` | 修改 | 邮件开关、告警卡片网格、告警页两栏布局；**恢复被误删的「全部」标签与级别/设备筛选**，并记住选中值 |
| `iot-web-admin/styles.css` | 修改 | 左右独立滚动、顶部栏固定、告警卡片网格、右侧邮件面板 |

行为变化：

1. **邮件总开关**：告警中心右侧「邮件通知」面板顶部新增复选框。
   关闭后**自动发送和手动「发一封汇总」都不发**（返回"邮件通知已关闭"），随时可切回。
   状态存数据库 `alert_settings`，重启服务后仍保持。
2. **独立滚动**：左侧导航栏与右侧内容区各自滚动，顶部栏固定不动。
3. **告警卡片**：每条告警一张矩形卡片，按 `auto-fill` 网格排列，一行放满自动换行，卡片等高对齐。
4. **邮件设置位置**：从页面底部移到**右侧栏**（宽屏时与告警列表并排），窄屏自动移到上方。
5. **筛选修复**：上一版编辑时丢失的「全部」标签、级别下拉、设备下拉已恢复。

接口（需登录）：

| 方法 | 路径 | 请求体 | 说明 |
|---|---|---|---|
| POST | `/api/agent/notify-settings` | `{"email_enabled": true}` | 保存开关 |
| GET | `/api/agent/notify-status` | — | 返回值新增 `email_enabled` |

## 20. 部署步骤

### 20.1 备份（先做，此处在服务器）

```bash
cd /opt/iot-backend
STAMP=$(date +%F-%H%M)
for f in agent-server.js alert-scanner.js alert-notify.js; do
  [ -f "$f" ] && cp -a "$f" "$f.bak.$STAMP"
done
cp -a /var/www/iot-web-admin/app.js "/var/www/iot-web-admin/app.js.bak.$STAMP"
cp -a /var/www/iot-web-admin/styles.css "/var/www/iot-web-admin/styles.css.bak.$STAMP"
```

### 20.2 上传（在你的 Windows 上执行）

```powershell
scp iot-backend\agent-server.js iot-backend\alert-notify.js iot-backend\alert-scanner.js root@<YOUR_SERVER_IP>:/opt/iot-backend/
scp iot-backend\sql\alerts-v3.sql root@<YOUR_SERVER_IP>:/opt/iot-backend/sql/
scp iot-web-admin\app.js iot-web-admin\styles.css root@<YOUR_SERVER_IP>:/var/www/iot-web-admin/
```

### 20.3 建表与重启（服务器）

```bash
cd /opt/iot-backend
mysql -u iotuser -p iot_data < sql/alerts-v3.sql
systemctl restart iot-agent
systemctl restart iot-alert-scanner
```

> 代码里也会在第一次发信/查询时自动 `CREATE TABLE IF NOT EXISTS` 并写入默认值，
> 但建议仍手动执行一次 SQL，省得首次请求多一次建表。

### 20.4 验证

1. 浏览器 `Ctrl+F5` 强刷（`app.js`、`styles.css` 都有缓存）。
2. 左侧导航滚动到告警中心，应看到：
   - 顶部 5 个统计卡片；
   - 左侧筛选区（未确认/已确认/已恢复/全部 + 级别 + 设备）；
   - 告警以矩形卡片网格排列（例如宽屏一行 3 张左右），卡片底部按钮对齐；
   - 右侧「邮件通知」面板，顶部有**开启/关闭**复选框、SMTP 状态、今日已发、收件人列表。
3. 滚动右侧内容时，左侧导航保持不动；滚动左侧时右侧不动。
4. 点开关关闭 → 刷新页面仍显示"已关闭" → 点「发一封汇总」应提示「未发送：邮件通知已关闭」→ 再点开关开启可正常发送。

### 20.5 回滚

```bash
cd /opt/iot-backend
STAMP=<你的备份后缀>
for f in agent-server.js alert-scanner.js alert-notify.js; do
  [ -f "$f.bak.$STAMP" ] && cp -a "$f.bak.$STAMP" "$f"
done
cp -a "/var/www/iot-web-admin/app.js.bak.$STAMP" /var/www/iot-web-admin/app.js
cp -a "/var/www/iot-web-admin/styles.css.bak.$STAMP" /var/www/iot-web-admin/styles.css
systemctl restart iot-agent iot-alert-scanner
```

> `alert_settings` 表可保留，旧代码不读它，无影响。
