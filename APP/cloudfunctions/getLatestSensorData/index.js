const cloud = require('wx-server-sdk');

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV,
});

const db = cloud.database();

const ok = (data = {}) => ({ success: true, ...data });
const fail = (errCode, errMsg) => ({ success: false, errCode, errMsg });

exports.main = async (event, context) => {
  try {
    const gatewayId = String((event && event.gatewayId) || 'esp32');

    // 默认取三个节点各一条最新
    const res = await db
      .collection('sensor_latest')
      .where({ gatewayId })
      .get();

    // 按 nodeId 排序并补齐 1..3
    const map = new Map();
    for (const row of res.data || []) {
      map.set(Number(row.nodeId), row);
    }

    const nodes = [1, 2, 3].map((id) => {
      const row = map.get(id);
      if (!row) {
        return {
          nodeId: id,
          online: false,
          air: { valid: false },
          gps: { valid: false },
          battery: { valid: false },
          lastUpdateTime: 0,
          serverTime: 0,
          receivedAtMs: 0,
        };
      }
      return {
        nodeId: id,
        online: true,
        air: row.air || { valid: false },
        gps: row.gps || { valid: false },
        battery: row.battery || { valid: false },
        lastUpdateTime: row.lastUpdateTime || 0,
        serverTime: row.serverTime ? new Date(row.serverTime).getTime() : 0,
        receivedAtMs: Number(row.receivedAtMs || 0),
      };
    });

    return ok({
      gatewayId,
      nodes,
      serverTime: Date.now(),
    });
  } catch (e) {
    return fail('EXCEPTION', e && e.message ? e.message : String(e));
  }
};
