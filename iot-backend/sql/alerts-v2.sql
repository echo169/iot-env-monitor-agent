-- 告警模块 v2：邮件汇总所需的增量变更
-- 可重复执行。前提：已执行过 sql/alerts.sql。
-- 用法：mysql -u iotuser -p iot_data < sql/alerts-v2.sql

-- 1) 收件人表（若之前漏建，这里补上）
CREATE TABLE IF NOT EXISTS notify_channels (
  id         INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  type       ENUM('email','webhook') NOT NULL DEFAULT 'email',
  address    VARCHAR(255) NOT NULL,
  min_level  ENUM('high','warn','info') NOT NULL DEFAULT 'warn',
  enabled    TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_addr (type, address)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 2) 通知记录增加 digest 类型（一封汇总邮件记一条，alert_id=0）
ALTER TABLE alert_notifications
  MODIFY COLUMN kind ENUM('new','remind','resolved','digest') NOT NULL;

-- 校验
SELECT 'notify_channels' AS t, COUNT(*) AS rows_now FROM notify_channels
UNION ALL
SELECT 'alert_notifications', COUNT(*) FROM alert_notifications;
