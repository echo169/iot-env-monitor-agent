require('dotenv').config();
const express = require('express');
const axios = require('axios');
const mysql = require('mysql2/promise');
const mqtt = require('mqtt');      // 新增

const app = express();
app.use(express.json());           // 解析 POST JSON

// CORS 跨域设置
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

const port = process.env.PORT || 3000;

// ========== 建立MySQL连接池 ==========
const dbPool = mysql.createPool({
  host: process.env.MYSQL_HOST || 'localhost',
  port: process.env.MYSQL_PORT || 3306,
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASS,
  database: process.env.MYSQL_DB
});

// Dust rows are stored with the canonical schema: temperature (°C), humidity (%).
function normalizeDustRecord(record) {
  return record;
}

// ========== MQTT 客户端（用于下发指令） ==========
const mqttClient = mqtt.connect(process.env.MQTT_BROKER, {
  username: process.env.MQTT_USER,
  password: process.env.MQTT_PASS,
  clientId: `backend_${Math.random().toString(16).slice(2, 8)}`,
  clean: true,
});

mqttClient.on('connect', () => {
  console.log('Backend MQTT client connected');
});

mqttClient.on('error', (err) => {
  console.error('Backend MQTT error:', err);
});

// ========== 设备控制接口 ==========
app.post('/api/device/control', (req, res) => {
  const { deviceId, command, value } = req.body;
  if (!deviceId || !command) {
    return res.status(400).json({ error: '缺少参数' });
  }

  // 目前只处理 set_interval 命令
  if (command === 'set_interval') {
    const intervalSec = parseInt(value);
    if (isNaN(intervalSec) || intervalSec < 0) {
      return res.status(400).json({ error: '无效的间隔值' });
    }

    // 构造 MQTT 控制消息，格式：{"cmd":"set_interval","value":1800}
    const payload = JSON.stringify({
      cmd: 'set_interval',
      value: intervalSec,
    });

    const controlTopic = 'lora/control/esp32';   // 与设备订阅主题一致

    mqttClient.publish(controlTopic, payload, { qos: 1 }, (err) => {
      if (err) {
        console.error('MQTT publish error:', err);
        return res.status(500).json({ error: '指令下发失败' });
      }
      console.log(`Control command sent: ${payload}`);
      res.json({ status: 'ok', message: '指令已下发' });
    });
  } else {
    res.status(400).json({ error: '未知命令' });
  }
});

// ---------- 历史数据查询接口 ----------
app.get('/api/device/history', async (req, res) => {
  const { deviceId, startTime, endTime } = req.query;
  if (!deviceId || !startTime || !endTime) {
    return res.status(400).json({ error: '缺少必要参数' });
  }

  // 转换为本地时间字符串，避免 ISOString 导致的时区偏移问题
  const formatLocalTime = (ts) => {
    const d = new Date(Number(ts));
    const offset = d.getTimezoneOffset() * 60000;
    const localISOTime = new Date(d.getTime() - offset).toISOString().slice(0, 19).replace('T', ' ');
    return localISOTime;
  };

  const startDate = formatLocalTime(startTime);
  const endDate = formatLocalTime(endTime);

  try {
    let rows;
    if (deviceId.startsWith('node_')) {
      // 查询 Lora 设备历史
      [rows] = await dbPool.execute(
        `SELECT * FROM device_lora WHERE node_id = ? AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 500`,
        [deviceId, startDate, endDate]
      );
      const formatted = rows.map(item => ({
        ...item,
        temperature: Number(item.temperature).toFixed(1),
        humidity: Number(item.humidity).toFixed(1),
        co2: Number(item.co2).toFixed(1),
        ch2o: Number(item.ch2o).toFixed(0),
        tvoc: Number(item.tvoc).toFixed(0),
        pm25: Number(item.pm25).toFixed(1),
        pm10: Number(item.pm10).toFixed(1),
        adc1: Number(item.adc1).toFixed(2),
        adc2: Number(item.adc2).toFixed(2),
        adc3: Number(item.adc3).toFixed(2),
      }));
      return res.json({ status: 'ok', data: formatted });
    } else {
      // 查询 Dust 设备历史
      [rows] = await dbPool.execute(
        `SELECT * FROM device_dust WHERE device_id = ? AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 500`,
        [deviceId, startDate, endDate]
      );
      const formatted = rows.map(item => ({
        ...normalizeDustRecord(item),
        temperature: Number(item.temperature).toFixed(1),
        humidity: Number(item.humidity).toFixed(1),
        noise: Number(item.noise).toFixed(1),
        pm25: Number(item.pm25).toFixed(1),
        pm10: Number(item.pm10).toFixed(1),
        pressure: Number(item.pressure).toFixed(1),
        wind_speed: Number(item.wind_speed).toFixed(1),
        wind_direction: item.wind_direction || '--',
      }));
      return res.json({ status: 'ok', data: formatted });
    }
  } catch (err) {
    console.error('历史数据查询失败:', err);
    res.status(500).json({ error: '数据库查询失败' });
  }
});

// ========== IAM 获取Token（仅hi3861用） ==========
async function getToken() {
  const url = `https://iam.${process.env.REGION}.myhuaweicloud.com/v3/auth/tokens`;
  const payload = {
    auth: {
      identity: {
        methods: ['password'],
        password: {
          user: {
            name: process.env.IAM_USERNAME,
            password: process.env.IAM_PASSWORD,
            domain: { name: process.env.IAM_DOMAIN }
          }
        }
      },
      scope: { project: { id: process.env.PROJECT_ID } }
    }
  };
  try {
    const res = await axios.post(url, payload, {
      headers: { 'Content-Type': 'application/json' }
    });
    return res.headers['x-subject-token'];
  } catch (err) {
    console.error('IAM token获取失败', err.response?.data);
    return null;
  }
}

// ========== 最新数据接口 ==========
app.get('/api/device/latest', async (req, res) => {
  const deviceId = req.query.deviceId;
  if (!deviceId) return res.status(400).json({ error: 'deviceId参数必传' });

  // 1. Lora 设备 (以 node_ 开头)
  if (deviceId.startsWith('node_')) {
    try {
      const [rows] = await dbPool.execute(
        `SELECT * FROM device_lora WHERE node_id = ? ORDER BY created_at DESC LIMIT 1`, [deviceId]
      );
      if (!rows || rows.length === 0)
        return res.status(404).json({ error: '没查到该设备的数据' });
      
      const data = rows[0];
      return res.json({
        status: 'ok',
        deviceId,
        ...data,
        temperature: Number(data.temperature).toFixed(1),
        humidity: Number(data.humidity).toFixed(1),
        co2: Number(data.co2).toFixed(1),
        ch2o: Number(data.ch2o).toFixed(0),
        tvoc: Number(data.tvoc).toFixed(0),
        pm25: Number(data.pm25).toFixed(1),
        pm10: Number(data.pm10).toFixed(1),
        adc1: Number(data.adc1).toFixed(2),
        adc2: Number(data.adc2).toFixed(2),
        adc3: Number(data.adc3).toFixed(2),
      });
    } catch (err) {
      console.error('MySQL查lora设备失败:', err);
      return res.status(500).json({ error: 'MySQL查询失败' });
    }
  }

  // 2. Dust 设备
  if (
    deviceId === process.env.DUST_DEVICE_ID ||
    (process.env.DUST_DEVICE_ID_LIST && process.env.DUST_DEVICE_ID_LIST.split(',').includes(deviceId))
  ) {
    // === 查MySQL本地最新 dust 数据 ===
    try {
      const [rows] = await dbPool.execute(
        `SELECT * FROM device_dust WHERE device_id = ? ORDER BY created_at DESC LIMIT 1`, [deviceId]
      );
      if (!rows || rows.length === 0)
        return res.status(404).json({ error: '没查到该设备的数据' });
      const data = normalizeDustRecord(rows[0]);
      // 转为小程序期望字段
      res.json({
        status: 'ok',
        deviceId,
        temperature: Number(data.temperature).toFixed(1),
        humidity: Number(data.humidity).toFixed(1),
        noise: Number(data.noise).toFixed(1),
        pm25: Number(data.pm25).toFixed(1),
        pm10: Number(data.pm10).toFixed(1),
        pressure: Number(data.pressure).toFixed(1),
        wind_speed: Number(data.wind_speed).toFixed(1),
        wind_direction: data.wind_direction,
        created_at: data.created_at,
      });
    } catch (err) {
      console.error('MySQL查dust设备失败:', err);
      res.status(500).json({ error: 'MySQL查询失败' });
    }
    return;
  }


  // =========== hi3861（华为云直连） ===========
  if (
    deviceId === process.env.HI3861_DEVICE_ID ||
    (process.env.HI3861_DEVICE_ID_LIST && process.env.HI3861_DEVICE_ID_LIST.split(',').includes(deviceId))
  ) {
    const endpoint = process.env.ENDPOINT;
    const projectId = process.env.PROJECT_ID;
    const token = await getToken();
    if (!token) return res.status(500).json({ error: '无法获取华为云token' });

    const iotApi = `${endpoint}/v5/iot/${projectId}/devices/${deviceId}/shadow`;
    try {
      const response = await axios.get(iotApi, { headers: { 'X-Auth-Token': token } });
      const shadowArr = response.data.shadow || [];
      const attributeShadow = shadowArr.find(sh => sh.service_id === 'attribute');
      const reported = attributeShadow?.reported?.properties || {};
      res.json({
        status: 'ok',
        deviceId,
        led: reported.led ?? null,
        temperature: reported.temperature ?? null,
        humidity: reported.humidity ?? null,
        event_time: attributeShadow?.reported?.event_time ?? null
      });
    } catch (err) {
      console.error('IoT平台请求hi3861失败', err.response?.data);
      res.status(500).json({ error: '华为云影子设备接口请求失败', details: err.response?.data });
    }
    return;
  }

  // 其它设备未配置
  res.status(400).json({ error: '未知的设备ID' });
});

app.listen(port, () => {
  console.log(`IoT device API server running at http://localhost:${port}`);
});
