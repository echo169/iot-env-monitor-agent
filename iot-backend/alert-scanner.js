// alert-scanner.js —— 告警扫描常驻进程
// 独立于 agent-server 运行：agent 重启不会中断告警巡检。
// 用法：node alert-scanner.js    环境变量见 .env.example
require('dotenv').config();
const mysql = require('mysql2/promise');
const { scanOnce } = require('./alert-engine');
const { sendDigest } = require('./alert-notify');

const INTERVAL_MS = Math.max(Number(process.env.SCAN_INTERVAL_MS || 60000), 10000);

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASS,
  database: process.env.MYSQL_DB,
  waitForConnections: true,
  connectionLimit: 2,
});

// duration_sec 的计时状态，必须在轮次之间保留
const pending = new Map();
let running = false;
let stopped = false;

async function tick() {
  if (running || stopped) return;
  running = true;
  try {
    const result = await scanOnce(pool, { pending, logger: console });
    if (result.opened || result.resolved || result.errors) {
      console.log(
        `[scan] 规则=${result.rules} 设备=${result.devices} 新增=${result.opened} ` +
        `更新=${result.updated} 恢复=${result.resolved} 错误=${result.errors} 耗时=${result.duration_ms}ms`,
      );
    }

    // 每轮都尝试发汇总邮件：sendDigest 内部会判断
    //（没有未通知的告警 / 今日已满 3 封 都不发），失败则下一轮自动重试
    try {
      const mail = await sendDigest(pool, { logger: console });
      if (mail.sent) {
        console.log(`[scan] 已发送告警汇总邮件：${mail.count} 条，收件人 ${mail.recipients} 个`);
      } else if (!/已通知过|没有未恢复告警|不足|已关闭/.test(mail.reason)) {
        console.log(`[scan] 未发送邮件：${mail.reason}`);
      }
    } catch (err) {
      console.error('[scan] 发送汇总邮件失败:', err.message);
    }
  } catch (err) {
    console.error('[scan] 本轮扫描失败:', err.message);
  } finally {
    running = false;
  }
}

async function shutdown(signal) {
  if (stopped) return;
  stopped = true;
  console.log(`[scan] 收到 ${signal}，正在退出...`);
  clearInterval(timer);
  try {
    await pool.end();
  } catch (err) {
    // 忽略
  }
  process.exit(0);
}

const timer = setInterval(tick, INTERVAL_MS);
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

console.log(`[scan] 告警扫描已启动，间隔 ${INTERVAL_MS}ms`);
tick();
