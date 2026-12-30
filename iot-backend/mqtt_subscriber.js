require('dotenv').config();
const mqtt = require('mqtt');
const mysql = require('mysql2/promise');

// MySQL 连接池
const dbPool = mysql.createPool({
  host: process.env.MYSQL_HOST,
  port: process.env.MYSQL_PORT,
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASS,
  database: process.env.MYSQL_DB,
  waitForConnections: true,
  connectionLimit: 10,
});

// MQTT 配置
const MQTT_BROKER = process.env.MQTT_BROKER;
const MQTT_USER = process.env.MQTT_USER;
const MQTT_PASS = process.env.MQTT_PASS;
const MQTT_TOPIC_DUST = 'DATA';
const MQTT_TOPIC_LORA = 'DATA_lora';

const client = mqtt.connect(MQTT_BROKER, {
  username: MQTT_USER,
  password: MQTT_PASS,
  clientId: `subscriber_${Math.random().toString(16).slice(2, 8)}`,
  clean: true,
});

client.on('connect', () => {
  console.log('Connected to MQTT broker');
  // 订阅两个主题
  client.subscribe([MQTT_TOPIC_DUST, MQTT_TOPIC_LORA], (err) => {
    if (!err) {
      console.log(`Subscribed to topics: ${MQTT_TOPIC_DUST}, ${MQTT_TOPIC_LORA}`);
    } else {
      console.error('Subscribe error:', err);
    }
  });
});

client.on('message', async (topic, message) => {
  try {
    const payload = message.toString();
    console.log(`Received from [${topic}]:`, payload);

    if (topic === MQTT_TOPIC_DUST) {
      await handleDustData(payload);
    } else if (topic === MQTT_TOPIC_LORA) {
      await handleLoraData(payload);
    }

  } catch (err) {
    console.error('Failed to process MQTT message:', err.message);
  }
});

// 处理粉尘数据 (device_dust)
async function handleDustData(payload) {
  // 解析格式： "node_0 0: 2026/04/02,06:54:10, 25, 60, 45, 10, 20, 1013, 2, 3"
  const colonIndex = payload.indexOf(':');
  if (colonIndex === -1) return;

  const afterColon = payload.substring(colonIndex + 1).trim();
  const parts = afterColon.split(',').map(p => p.trim());
  if (parts.length < 9) return;

  const eventTimeStr = `${parts[0]} ${parts[1]}`.replace(/\//g, '-');
  const humidity = (parseFloat(parts[2]) / 10).toFixed(1);
  const temperature = (parseFloat(parts[3]) / 10).toFixed(1);
  const noise = (parseFloat(parts[4]) / 10).toFixed(1);
  const pm25 = (parseFloat(parts[5]) / 10).toFixed(1);
  const pm10 = (parseFloat(parts[6]) / 10).toFixed(1);
  const pressure = (parseFloat(parts[7]) / 10).toFixed(1);
  const wind_speed = (parseFloat(parts[8]) / 10).toFixed(1);
  
  // 恢复风向映射逻辑
  let wind_direction_raw = parts.length > 9 ? parseFloat(parts[9]) : null;
  const directionMap = {
    0: 'NORTH', 1: 'NORTHEAST', 2: 'EAST', 3: 'SOUTHEAST',
    4: 'SOUTH', 5: 'SOUTHWEST', 6: 'WEST', 7: 'NORTHWEST'
  };
  let wind_direction = wind_direction_raw !== null && directionMap[wind_direction_raw]
    ? directionMap[wind_direction_raw]
    : null;

  const deviceId = process.env.DUST_DEVICE_ID;

  const sql = `INSERT INTO device_dust
               (device_id, temperature, humidity, noise, pm25, pm10, pressure, wind_speed, wind_direction, event_time)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const values = [
    deviceId, temperature, humidity, noise, pm25, pm10, 
    pressure, wind_speed, wind_direction, eventTimeStr
  ];

  await dbPool.execute(sql, values);
  console.log(`Inserted dust data for ${deviceId}`);
}

// 处理 Lora 数据 (device_lora)
async function handleLoraData(payload) {
  // 解析格式： "node_1: 0,0,0,0,26.0,42.2,427,2.00,15.00,5,6,1.43,1.18,1.19"
  const colonIndex = payload.indexOf(':');
  if (colonIndex === -1) {
    console.warn('Invalid Lora payload:', payload);
    return;
  }

  const nodeId = payload.substring(0, colonIndex).trim(); // "node_1"
  const afterColon = payload.substring(colonIndex + 1).trim();
  const parts = afterColon.split(',').map(p => p.trim());

  if (parts.length < 14) {
    console.warn('Insufficient Lora data fields:', parts.length);
    return;
  }

  const sql = `INSERT INTO device_lora 
               (node_id, sw1, sw2, sw3, sw4, temperature, humidity, co2, ch2o, tvoc, pm25, pm10, adc1, adc2, adc3) 
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  
  const values = [
    nodeId,
    parseInt(parts[0]), parseInt(parts[1]), parseInt(parts[2]), parseInt(parts[3]), // 开关
    parseFloat(parts[4]), parseFloat(parts[5]), // 温湿度
    parseFloat(parts[6]), parseFloat(parts[7]), parseFloat(parts[8]), // CO2, CH2O, TVOC
    parseFloat(parts[9]), parseFloat(parts[10]), // PM2.5, PM10
    parseFloat(parts[11]), parseFloat(parts[12]), parseFloat(parts[13]) // ADC1, 2, 3
  ];

  await dbPool.execute(sql, values);
  console.log(`Inserted Lora data for ${nodeId}`);
}

client.on('error', (err) => {
  console.error('MQTT client error:', err);
});

// 优雅退出
process.on('SIGINT', async () => {
  console.log('Closing connections...');
  await client.end();
  await dbPool.end();
  process.exit(0);
});

