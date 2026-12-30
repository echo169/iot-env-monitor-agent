// alert-notify.js —— 告警邮件汇总（一个邮件包含全部未恢复告警）
// 规则：
//   1) 一次只发一封，正文包含当前所有未恢复告警的设备信息；
//   2) 每天最多发 ALERT_EMAIL_MAX_PER_DAY 封（默认 3）；
//   3) 已经通知过且仍未处理的告警，不重复触发新邮件（除非 force）。
'use strict';

const MAX_PER_DAY = () => Number(process.env.ALERT_EMAIL_MAX_PER_DAY || 3);

// ---- 邮件总开关（存 alert_settings 表，网页上可随时切换） ----
let settingsReady = false;

async function ensureSettings(pool) {
  if (settingsReady) return;
  await pool.query(
    'CREATE TABLE IF NOT EXISTS alert_settings (' +
    'k VARCHAR(64) NOT NULL PRIMARY KEY, v VARCHAR(255) NOT NULL, ' +
    'updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' +
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4',
  );
  await pool.query("INSERT IGNORE INTO alert_settings (k, v) VALUES ('email_enabled', '1')");
  settingsReady = true;
}

async function isEmailEnabled(pool) {
  try {
    await ensureSettings(pool);
    const [[row]] = await pool.query("SELECT v FROM alert_settings WHERE k = 'email_enabled'");
    return !row || row.v !== '0';
  } catch (err) {
    // 表不可用时沿用旧行为（默认启用），避免升级瞬间把邮件全停掉
    return true;
  }
}

async function setEmailEnabled(pool, enabled) {
  await ensureSettings(pool);
  await pool.query(
    "INSERT INTO alert_settings (k, v) VALUES ('email_enabled', ?) " +
    'ON DUPLICATE KEY UPDATE v = VALUES(v)',
    [enabled ? '1' : '0'],
  );
  return Boolean(enabled);
}

function smtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && process.env.SMTP_FROM);
}

function loadNodemailer() {
  try {
    return require('nodemailer');
  } catch (err) {
    return null;
  }
}

const DEVICE_LABEL = (id) => {
  if (id === 'dust') return '环境监测站';
  const matched = String(id).match(/node_(\d)/);
  return matched ? `LoRa 节点 ${matched[1]}` : String(id);
};

const METRIC_META = {
  offline: { label: '离线时长', unit: '分钟' },
  temperature: { label: '温度', unit: '°C' },
  humidity: { label: '湿度', unit: '%' },
  co2: { label: 'CO₂', unit: 'ppm' },
  ch2o: { label: '甲醛', unit: 'μg/m³' },
  tvoc: { label: 'TVOC', unit: 'μg/m³' },
  pm25: { label: 'PM2.5', unit: 'μg/m³' },
  pm10: { label: 'PM10', unit: 'μg/m³' },
  adc1: { label: '电压', unit: 'V' },
};

const LEVEL_LABEL = { high: '高', warn: '中', info: '低' };

function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatValue(alert) {
  if (alert.trigger_value === null || alert.trigger_value === undefined) return '--';
  const value = Number(alert.trigger_value);
  if (alert.metric === 'offline') {
    // 离线自带单位，调用方不要再拼单位
    const days = value / 1440;
    if (days >= 30) return '30天以上';
    if (days >= 1) return `${days.toFixed(1)}天`;
    const hours = value / 60;
    return hours >= 1 ? `${hours.toFixed(1)}小时` : `${Math.round(value)}分钟`;
  }
  return value.toFixed(1);
}

// 供表格/文本统一取「数值 + 单位」，离线只回数值文本
function valueWithUnit(alert) {
  const meta = METRIC_META[alert.metric] || { label: alert.metric, unit: '' };
  const shown = formatValue(alert);
  if (alert.metric === 'offline') return shown;
  return meta.unit ? `${shown} ${meta.unit}` : shown;
}

function thresholdWithUnit(alert) {
  if (alert.metric === 'offline') return `${Number(alert.threshold)} 分钟`;
  const meta = METRIC_META[alert.metric] || { unit: '' };
  return meta.unit ? `${Number(alert.threshold)} ${meta.unit}` : `${Number(alert.threshold)}`;
}

function formatTime(value) {
  if (!value) return '--';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function loadRecipients(pool) {
  const [rows] = await pool.execute(
    "SELECT id, address FROM notify_channels WHERE type='email' AND enabled=1 ORDER BY id",
  );
  return rows;
}

async function countToday(pool) {
  const [[row]] = await pool.query(
    "SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM alert_notifications " +
    "WHERE kind='digest' AND status='sent' AND DATE(created_at)=CURDATE()",
  );
  return { count: Number(row.n || 0), lastAt: row.last_at || null };
}

async function loadDigestAlerts(pool) {
  const [rows] = await pool.execute(
    `SELECT a.*, r.name AS rule_name FROM alerts a
     LEFT JOIN alert_rules r ON r.id = a.rule_id
     WHERE a.status <> 'resolved'
     ORDER BY FIELD(a.level,'high','warn','info'), a.last_seen DESC`,
  );
  return rows;
}

function buildBody(alerts) {
  const high = alerts.filter((a) => a.level === 'high').length;
  const warn = alerts.filter((a) => a.level === 'warn').length;
  const rows = alerts.map((a) => {
    const meta = METRIC_META[a.metric] || { label: a.metric, unit: '' };
    return `<tr>
      <td>${esc(DEVICE_LABEL(a.device_id))}</td>
      <td>${esc(a.rule_name || meta.label)}</td>
      <td>${esc(LEVEL_LABEL[a.level] || a.level)}</td>
      <td>${esc(valueWithUnit(a))}</td>
      <td>${esc(thresholdWithUnit(a))}</td>
      <td>${esc(formatTime(a.first_seen))}</td>
      <td>${esc(formatTime(a.last_seen))}</td>
      <td>${a.occurrences}</td>
    </tr>`;
  }).join('');

  const html = `
    <div style="font-family:-apple-system,'Microsoft YaHei',sans-serif;color:#18212f">
      <h2 style="margin:0 0 8px">环境监测告警汇总</h2>
      <p style="margin:0 0 12px;color:#5b6472">
        当前未恢复告警 <strong>${alerts.length}</strong> 条：高危 ${high} 条，中危 ${warn} 条。
      </p>
      <table cellspacing="0" cellpadding="6" border="0" style="border-collapse:collapse;font-size:13px">
        <thead>
          <tr style="background:#eef1f7">
            <th align="left">设备</th><th align="left">规则</th><th align="left">级别</th>
            <th align="left">当前值</th><th align="left">阈值</th>
            <th align="left">首次</th><th align="left">最近</th><th align="left">次数</th>
          </tr>
        </thead>
        <tbody>${rows.replace(/<td>/g, '<td style="border-top:1px solid #e6e9ef">')}</tbody>
      </table>
      <p style="margin:14px 0 0;color:#7b8494;font-size:12px">
        本邮件由环境监测平台自动发送；同一批告警未处理时不会重复发送，每天最多 3 封。
      </p>
    </div>`;

  const text = alerts.map((a) => {
    const meta = METRIC_META[a.metric] || { label: a.metric, unit: '' };
    return `- [${LEVEL_LABEL[a.level] || a.level}] ${DEVICE_LABEL(a.device_id)} / ${a.rule_name || meta.label}：` +
      `${valueWithUnit(a)}（阈值 ${thresholdWithUnit(a)}），首次 ${formatTime(a.first_seen)}`;
  }).join('\n');

  return { html, text: `环境监测告警汇总（${alerts.length} 条）\n\n${text}` };
}

/**
 * 发送告警汇总邮件。
 * @param {object} pool
 * @param {{force?: boolean, logger?: Console}} options force=true 表示忽略"已通知过"检查，但仍受每日上限约束
 */
async function sendDigest(pool, options = {}) {
  const logger = options.logger || console;
  const force = Boolean(options.force);

  // 总开关关闭时一律不发（包括手动"发一封汇总"）
  if (!(await isEmailEnabled(pool))) {
    return { sent: false, reason: '邮件通知已关闭（可在网页告警中心开启）' };
  }

  if (!smtpConfigured()) {
    return { sent: false, reason: 'SMTP 未配置（请在 .env 设置 SMTP_HOST/PORT/USER/PASS/FROM）' };
  }
  const nodemailer = loadNodemailer();
  if (!nodemailer) {
    return { sent: false, reason: '服务器未安装 nodemailer（请执行 npm install）' };
  }

  const recipients = await loadRecipients(pool);
  if (!recipients.length) return { sent: false, reason: '没有启用的收件人' };

  const today = await countToday(pool);
  const max = MAX_PER_DAY();
  if (today.count >= max) {
    return { sent: false, reason: `今日已达上限 ${max} 封`, todayCount: today.count, max };
  }

  // 最小间隔：两次「自动」发送之间至少隔 N 分钟（手动强制发送不受限）
  const minInterval = Number(process.env.ALERT_EMAIL_MIN_INTERVAL_MIN || 30);
  if (!force && today.lastAt && minInterval > 0) {
    const elapsedMin = (Date.now() - new Date(today.lastAt).getTime()) / 60000;
    if (elapsedMin < minInterval) {
      const waitMin = Math.ceil(minInterval - elapsedMin);
      return {
        sent: false,
        reason: `距离上次发送不足 ${minInterval} 分钟，还需等待约 ${waitMin} 分钟`,
        todayCount: today.count,
        max,
      };
    }
  }

  const alerts = await loadDigestAlerts(pool);
  if (!alerts.length) return { sent: false, reason: '当前没有未恢复告警', todayCount: today.count, max };

  const unNotified = alerts.filter((a) => !a.last_notified_at);
  if (!unNotified.length && !force) {
    return { sent: false, reason: '这些告警已通知过且仍未处理，不重复发送', todayCount: today.count, max };
  }

  // 宽限：告警要持续 N 分钟才发，避免单个数据点抖动就发信
  const graceMin = Number(process.env.ALERT_EMAIL_GRACE_MIN || 3);
  const mature = unNotified.filter((a) => {
    if (graceMin <= 0) return true;
    const first = new Date(a.first_seen).getTime();
    return Number.isFinite(first) && Date.now() - first >= graceMin * 60000;
  });
  if (!mature.length && !force) {
    return {
      sent: false,
      reason: `新告警出现不足 ${graceMin} 分钟，等待其持续存在后再发送`,
      todayCount: today.count,
      max,
    };
  }

  const { html, text } = buildBody(alerts);
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || 'true') !== 'false',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });

  const subject = `[环境监测] 告警汇总 ${alerts.length} 条` +
    (alerts.some((a) => a.level === 'high') ? '（含高危）' : '');

  try {
    await transport.sendMail({
      from: process.env.SMTP_FROM,
      to: recipients.map((r) => r.address).join(','),
      subject,
      text,
      html,
    });
  } catch (err) {
    logger.error('[notify] 发送失败:', err.message);
    await pool.execute(
      "INSERT INTO alert_notifications (alert_id, channel_id, kind, status, error) VALUES (0, NULL, 'digest', 'failed', ?)",
      [String(err.message).slice(0, 250)],
    );
    return { sent: false, reason: `发送失败：${err.message}` };
  }

  const ids = alerts.map((a) => a.id);
  await pool.query(
    'UPDATE alerts SET last_notified_at = NOW(), notify_count = notify_count + 1 WHERE id IN (?)',
    [ids],
  );
  // 记录发送日志；即使失败也不影响"已发送"的事实，但要提示（每日上限依赖这张表）
  try {
    await pool.execute(
      "INSERT INTO alert_notifications (alert_id, channel_id, kind, status) VALUES (0, NULL, 'digest', 'sent')",
    );
  } catch (err) {
    logger.error('[notify] 发送成功但写日志失败（每日上限可能不准，请检查 alerts-v2.sql 是否已执行）:', err.message);
  }

  return { sent: true, count: alerts.length, recipients: recipients.length, todayCount: today.count + 1, max };
}

module.exports = {
  sendDigest, smtpConfigured, countToday, loadRecipients, buildBody,
  isEmailEnabled, setEmailEnabled,
};
