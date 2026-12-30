const cloud = require('wx-server-sdk');

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV,
});

const db = cloud.database();

const ok = (data = {}) => ({ success: true, ...data });
const fail = (errCode, errMsg) => ({ success: false, errCode, errMsg });

function normalizeNode(node) {
  const nodeId = Number(node.nodeId);
  if (![1, 2, 3].includes(nodeId)) return null;

  const air = node.air || {};
  const gps = node.gps || {};
  const battery = node.battery || {};

  return {
    nodeId,
    lastUpdateTime: Number(node.lastUpdateTime || 0),
    // 由云端写入：用于跨设备在线判断（不要用设备端 millis()）
    receivedAtMs: 0,
    air: {
      valid: !!air.valid,
      co2: Number(air.co2 || 0),
      ch2o: Number(air.ch2o || 0),
      tvoc: Number(air.tvoc || 0),
      pm25: Number(air.pm25 || 0),
      pm10: Number(air.pm10 || 0),
      temperature: Number(air.temperature || 0),
      humidity: Number(air.humidity || 0),
    },
    gps: {
      valid: !!gps.valid,
      time: String(gps.time || ''),
      latitude: String(gps.latitude || ''),
      ns: String(gps.ns || ''),
      longitude: String(gps.longitude || ''),
      ew: String(gps.ew || ''),
    },
    battery: {
      valid: !!battery.valid,
      voltage: Number(battery.voltage || 0),
      current: Number(battery.current || 0),
      level: Number(battery.level || 0),
    },
  };
}

/**
 * 支持两种调用方式：
 * 1) 小程序/云端 callFunction：event = { token, data: {...} }
 * 2) HTTP触发：event.body 是JSON字符串或对象（取决于平台注入方式）
 */
exports.main = async (event, context) => {
  try {
    const now = new Date();
    const receivedAtMs = now.getTime();

    // 兼容HTTP触发：body可能是string
    let payload = null;
    if (event && event.body) {
      payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
    } else {
      payload = event;
    }

    const expectedToken = process.env.INGEST_TOKEN || '';
    const token = (payload && payload.auth && payload.auth.token) || payload.token || '';
    if (!expectedToken) {
      return fail('SERVER_NOT_CONFIGURED', 'INGEST_TOKEN not set');
    }
    if (token !== expectedToken) {
      return fail('AUTH_FAILED', 'invalid token');
    }

    const gatewayId = String(payload.gatewayId || 'esp32');
    const ts = Number(payload.ts || Date.now());
    const nodesIn = Array.isArray(payload.nodes) ? payload.nodes : [];

    const nodes = nodesIn
      .map(normalizeNode)
      .filter(Boolean);

    if (nodes.length === 0) {
      return fail('BAD_REQUEST', 'nodes is empty');
    }

    // 写历史：每个node新增一条
    const historyWrites = nodes.map((n) =>
      db.collection('sensor_data').add({
        data: {
          gatewayId,
          timestamp: now,
          ts,
          nodeId: n.nodeId,
          air: n.air,
          gps: n.gps,
          battery: n.battery,
          lastUpdateTime: n.lastUpdateTime,
          receivedAtMs,
        },
      })
    );

    // 写最新：每个node upsert一条（按 nodeId + gatewayId）
    const latestWrites = nodes.map(async (n) => {
      const where = {
        nodeId: n.nodeId,
        gatewayId,
      };
      const existing = await db.collection('sensor_latest').where(where).get();
      const doc = {
        gatewayId,
        nodeId: n.nodeId,
        serverTime: now,
        receivedAtMs,
        ts,
        air: n.air,
        gps: n.gps,
        battery: n.battery,
        lastUpdateTime: n.lastUpdateTime,
      };

      if (existing.data && existing.data.length > 0) {
        return db.collection('sensor_latest').doc(existing.data[0]._id).update({ data: doc });
      }
      return db.collection('sensor_latest').add({ data: doc });
    });

    await Promise.all([...historyWrites, ...latestWrites]);

    return ok({
      serverTime: now.getTime(),
      written: {
        sensor_data: nodes.length,
        sensor_latest: nodes.length,
      },
    });
  } catch (e) {
    return fail('EXCEPTION', e && e.message ? e.message : String(e));
  }
};
