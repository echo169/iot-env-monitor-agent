-- 设备台账（站点 / 网关 / 设备）建表与初始数据
-- 现状拓扑：1 个站点、1 个网关、7 个 LoRa 节点（挂在该网关下）、
--           环境监测站（NBIOT_BC26）为 NB-IoT 直连，独立于网关（gateway_id 为空）。
-- 可重复执行。用法：mysql -u iotuser -p iot_data < sql/ledger.sql
-- 注意：设备 ID 沿用现有数据表里的 ID（NBIOT_BC26 / node_1~node_7），不修改历史数据。

CREATE TABLE IF NOT EXISTS sites (
  id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name           VARCHAR(100) NOT NULL,
  address        VARCHAR(255) NULL,
  latitude       DECIMAL(10,6) NULL,
  longitude      DECIMAL(10,6) NULL,
  project_code   VARCHAR(64) NULL,
  manager        VARCHAR(64) NULL,
  contact        VARCHAR(64) NULL,
  note           VARCHAR(255) NULL,
  enabled        TINYINT(1) NOT NULL DEFAULT 1,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS gateways (
  id               INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  site_id          INT UNSIGNED NOT NULL,
  name             VARCHAR(100) NOT NULL,
  model            VARCHAR(64) NULL,
  serial           VARCHAR(64) NULL,
  imei             VARCHAR(32) NULL,
  comm_type        ENUM('4G','WiFi','Ethernet') NOT NULL DEFAULT '4G',
  firmware_version VARCHAR(32) NULL,
  install_date     DATE NULL,
  note             VARCHAR(255) NULL,
  enabled          TINYINT(1) NOT NULL DEFAULT 1,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_gateways_site (site_id),
  CONSTRAINT fk_gateways_site FOREIGN KEY (site_id) REFERENCES sites(id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS devices (
  id                        VARCHAR(32) NOT NULL PRIMARY KEY,
  name                      VARCHAR(100) NOT NULL,
  type                      ENUM('dust','lora') NOT NULL,
  site_id                   INT UNSIGNED NULL,
  gateway_id                INT UNSIGNED NULL,
  model                     VARCHAR(64) NULL,
  install_position          VARCHAR(128) NULL,
  comm_type                 ENUM('NB-IoT','LoRa') NOT NULL DEFAULT 'LoRa',
  expected_interval_seconds INT UNSIGNED NOT NULL DEFAULT 300,
  install_date              DATE NULL,
  warranty_until            DATE NULL,
  battery_replaced_at       DATE NULL,
  owner                     VARCHAR(64) NULL,
  contact                   VARCHAR(64) NULL,
  note                      VARCHAR(255) NULL,
  enabled                   TINYINT(1) NOT NULL DEFAULT 1,
  created_at                DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at                DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_devices_site (site_id),
  KEY idx_devices_gateway (gateway_id),
  CONSTRAINT fk_devices_site FOREIGN KEY (site_id) REFERENCES sites(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_devices_gateway FOREIGN KEY (gateway_id) REFERENCES gateways(id)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 便捷查询视图：设备 + 站点名 + 网关名
CREATE OR REPLACE VIEW v_device_ledger AS
SELECT
  d.id, d.name, d.type,
  d.site_id, s.name AS site_name,
  d.gateway_id, g.name AS gateway_name,
  d.model, d.install_position, d.comm_type, d.expected_interval_seconds,
  d.install_date, d.warranty_until, d.battery_replaced_at,
  d.owner, d.contact, d.note, d.enabled, d.created_at, d.updated_at
FROM devices d
LEFT JOIN sites s ON s.id = d.site_id
LEFT JOIN gateways g ON g.id = d.gateway_id;

-- ---------- 初始数据（只补缺，不覆盖已有） ----------

-- 1) 一个站点
INSERT INTO sites (name, address, note)
SELECT '默认站点', '请在网页或 SQL 中补充地址', '初始站点，可改名'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM sites);

-- 2) 一个网关（LoRa 汇聚，4G 上报）
INSERT INTO gateways (site_id, name, comm_type, note)
SELECT s.id, '4G 网关（LoRa）', '4G', '主网关，待补充型号/序列号/IMEI'
FROM (SELECT id FROM sites ORDER BY id LIMIT 1) s
WHERE NOT EXISTS (SELECT 1 FROM gateways);

-- 3) 环境监测站（dust）：NB-IoT 直连，不挂网关
INSERT IGNORE INTO devices
  (id, name, type, site_id, gateway_id, model, install_position, comm_type, expected_interval_seconds, note)
SELECT 'NBIOT_BC26', '环境监测站', 'dust', s.id, NULL, 'CJ-702', '工地入口', 'NB-IoT', 60,
       'NB-IoT 直连，独立于 LoRa 网关'
FROM (SELECT id FROM sites ORDER BY id LIMIT 1) s;

-- 4) 7 个 LoRa 节点：全部挂到上面那个网关下
INSERT IGNORE INTO devices
  (id, name, type, site_id, gateway_id, model, install_position, comm_type, expected_interval_seconds)
SELECT CONCAT('node_', n.n), CONCAT('LoRa 节点 ', n.n), 'lora', s.id, g.id, 'STM32 + LoRa',
       CONCAT('节点 ', n.n, ' 安装位置（待填写）'), 'LoRa', 300
FROM (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
      UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7) n
JOIN (SELECT id FROM sites ORDER BY id LIMIT 1) s
JOIN (SELECT id FROM gateways ORDER BY id LIMIT 1) g;

-- 校验
SELECT id, name, type, site_id, gateway_id, comm_type, expected_interval_seconds
FROM v_device_ledger ORDER BY type, id;
