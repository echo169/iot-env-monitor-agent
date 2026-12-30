-- 告警模块建表脚本（在服务器上执行一次）
-- 用法：mysql -u iotuser -p iot_data < sql/alerts.sql
-- 说明：全部使用 utf8mb4；时间统一由 MySQL 的 NOW() 生成，避免 Node 时区影响。

CREATE TABLE IF NOT EXISTS alert_rules (
  id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name           VARCHAR(64)  NOT NULL,
  device_id      VARCHAR(32)  NOT NULL DEFAULT '*',      -- '*'=全部 / dust / node_1..node_7
  metric         VARCHAR(32)  NOT NULL,                  -- offline / temperature / humidity / co2 / ch2o / tvoc / pm25 / pm10 / adc1
  operator       ENUM('gt','gte','lt','lte','eq') NOT NULL DEFAULT 'gt',
  threshold      DECIMAL(12,3) NOT NULL,                 -- offline 规则的单位是「分钟」
  level          ENUM('high','warn','info') NOT NULL DEFAULT 'warn',
  duration_sec   INT UNSIGNED NOT NULL DEFAULT 0,        -- 条件持续多少秒才建告警（0=立即）
  remind_minutes INT UNSIGNED NOT NULL DEFAULT 360,      -- 未确认时的提醒间隔（0=不再提醒）
  notify         TINYINT(1) NOT NULL DEFAULT 1,
  enabled        TINYINT(1) NOT NULL DEFAULT 1,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_enabled (enabled)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS alerts (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  rule_id          INT UNSIGNED NOT NULL,
  device_id        VARCHAR(32) NOT NULL,
  metric           VARCHAR(32) NOT NULL,
  level            ENUM('high','warn','info') NOT NULL,
  status           ENUM('open','ack','resolved') NOT NULL DEFAULT 'open',
  dedupe_key       VARCHAR(80) NULL,        -- "规则ID:设备ID"，仅未恢复时有值；恢复时置 NULL
  trigger_value    DECIMAL(12,3) NULL,
  threshold        DECIMAL(12,3) NULL,
  first_seen       DATETIME NOT NULL,
  last_seen        DATETIME NOT NULL,
  occurrences      INT UNSIGNED NOT NULL DEFAULT 1,
  last_notified_at DATETIME NULL,
  notify_count     INT UNSIGNED NOT NULL DEFAULT 0,
  ack_by           VARCHAR(64) NULL,
  ack_note         VARCHAR(255) NULL,
  ack_at           DATETIME NULL,
  resolved_at      DATETIME NULL,
  -- 同一条规则对同一设备，最多只能存在一条未恢复告警
  UNIQUE KEY uk_dedupe (dedupe_key),
  KEY idx_status (status, level, last_seen),
  KEY idx_device (device_id, last_seen)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS notify_channels (
  id         INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  type       ENUM('email','webhook') NOT NULL DEFAULT 'email',
  address    VARCHAR(255) NOT NULL,
  min_level  ENUM('high','warn','info') NOT NULL DEFAULT 'warn',
  enabled    TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_addr (type, address)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS alert_notifications (
  id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  alert_id   BIGINT UNSIGNED NOT NULL,
  channel_id INT UNSIGNED NULL,
  kind       ENUM('new','remind','resolved') NOT NULL,
  status     ENUM('sent','failed','skipped') NOT NULL,
  error      VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_alert (alert_id),
  KEY idx_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 默认规则（阈值依据 CJ-702 规格书与 GB/T 18883-2022）
INSERT INTO alert_rules (name, device_id, metric, operator, threshold, level, remind_minutes)
SELECT * FROM (SELECT '设备离线' AS n, '*' AS d, 'offline' AS m, 'gt' AS o, 30 AS t, 'high' AS l, 360 AS r) AS tmp
WHERE NOT EXISTS (SELECT 1 FROM alert_rules WHERE metric = 'offline' AND device_id = '*');

INSERT INTO alert_rules (name, device_id, metric, operator, threshold, level)
SELECT * FROM (SELECT 'PM2.5 超标' AS n, '*' AS d, 'pm25' AS m, 'gt' AS o, 75 AS t, 'warn' AS l) AS tmp
WHERE NOT EXISTS (SELECT 1 FROM alert_rules WHERE metric = 'pm25' AND device_id = '*');

INSERT INTO alert_rules (name, device_id, metric, operator, threshold, level)
SELECT * FROM (SELECT 'PM10 超标' AS n, '*' AS d, 'pm10' AS m, 'gt' AS o, 150 AS t, 'warn' AS l) AS tmp
WHERE NOT EXISTS (SELECT 1 FROM alert_rules WHERE metric = 'pm10' AND device_id = '*');

INSERT INTO alert_rules (name, device_id, metric, operator, threshold, level)
SELECT * FROM (SELECT 'CO2 偏高' AS n, '*' AS d, 'co2' AS m, 'gt' AS o, 1000 AS t, 'warn' AS l) AS tmp
WHERE NOT EXISTS (SELECT 1 FROM alert_rules WHERE metric = 'co2' AND device_id = '*');

INSERT INTO alert_rules (name, device_id, metric, operator, threshold, level)
SELECT * FROM (SELECT '甲醛超标' AS n, '*' AS d, 'ch2o' AS m, 'gt' AS o, 80 AS t, 'warn' AS l) AS tmp
WHERE NOT EXISTS (SELECT 1 FROM alert_rules WHERE metric = 'ch2o' AND device_id = '*');

INSERT INTO alert_rules (name, device_id, metric, operator, threshold, level)
SELECT * FROM (SELECT 'TVOC 超标' AS n, '*' AS d, 'tvoc' AS m, 'gt' AS o, 600 AS t, 'warn' AS l) AS tmp
WHERE NOT EXISTS (SELECT 1 FROM alert_rules WHERE metric = 'tvoc' AND device_id = '*');
