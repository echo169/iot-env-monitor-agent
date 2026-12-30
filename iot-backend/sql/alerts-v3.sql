-- 告警模块 v3：邮件通知开关
-- 可重复执行。用法：mysql -u iotuser -p iot_data < sql/alerts-v3.sql

CREATE TABLE IF NOT EXISTS alert_settings (
  k          VARCHAR(64) NOT NULL PRIMARY KEY,
  v          VARCHAR(255) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 默认开启；网页上关闭后写入 '0'
INSERT IGNORE INTO alert_settings (k, v) VALUES ('email_enabled', '1');

SELECT k, v FROM alert_settings WHERE k = 'email_enabled';
