require('dotenv').config();
const mysql = require('mysql2/promise');
const axios = require('axios');
const cron = require('node-cron');

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST,
  port: process.env.MYSQL_PORT,
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASS,
  database: process.env.MYSQL_DB
});

const API_ENDPOINT = `http://localhost:${process.env.PORT}/api/device/latest`;
const DUST_DEVICE_ID = process.env.DUST_DEVICE_ID;
const HI3861_DEVICE_ID = process.env.HI3861_DEVICE_ID;

const deviceConfig = [
  {
    name: 'dust',
    deviceId: DUST_DEVICE_ID,
    table: 'device_dust',
    fields: [
      'temperature', 'humidity', 'noise', 'pm25', 'pm10',
      'pressure', 'wind_speed', 'wind_direction', 'event_time'
    ]
  },
  {
    name: 'hi3861',
    deviceId: HI3861_DEVICE_ID,
    table: 'device_hi3861',
    fields: [
      'led', 'temperature', 'humidity', 'event_time'
    ]
  }
];

function convertEventTime(str) {
  if (!str || typeof str !== 'string') return null;
  // 匹配"20260313T065410Z" -> 2026-03-13 06:54:10
  const m = str.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

async function fetchAndSaveDeviceData() {
  for (const dev of deviceConfig) {
    try {
      const url = `${API_ENDPOINT}?deviceId=${dev.deviceId}`;
      const { data } = await axios.get(url);
      let row = dev.fields.map(k => data[k] ?? null);

      // 处理 event_time
      let event_time_idx = dev.fields.findIndex(f => f === 'event_time');
      if (event_time_idx !== -1 && row[event_time_idx]) {
        row[event_time_idx] = convertEventTime(row[event_time_idx]);
      }

      // 插入SQL
      const sql = `INSERT INTO ${dev.table} (device_id, ${dev.fields.join(', ')}) VALUES (?, ${dev.fields.map(_ => '?').join(', ')})`;
      await pool.execute(sql, [dev.deviceId, ...row]);
      console.log(`[${new Date().toISOString()}] 已入库 ${dev.name}：${JSON.stringify(row)}`);
    } catch (e) {
      console.error(`[${dev.name}] 数据拉取或入库失败:`, e.message);
    }
  }
}

// 定时每1分钟执行一次
cron.schedule('*/1 * * * *', () => {
  console.log('定时采集任务启动...', new Date().toLocaleString());
  fetchAndSaveDeviceData();
});

fetchAndSaveDeviceData(); // 脚本启动时先运行一次