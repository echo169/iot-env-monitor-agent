const cloud = require("wx-server-sdk");
cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV,
});

const db = cloud.database();
const _ = db.command;

const getOpenId = async () => {
  const wxContext = cloud.getWXContext();
  return {
    openid: wxContext.OPENID,
    appid: wxContext.APPID,
    unionid: wxContext.UNIONID,
  };
};

const getMiniProgramCode = async () => {
  const resp = await cloud.openapi.wxacode.get({
    path: "pages/index/index",
  });
  const { buffer } = resp;
  const upload = await cloud.uploadFile({
    cloudPath: "code.png",
    fileContent: buffer,
  });
  return upload.fileID;
};

const createCollection = async () => {
  try {
    await db.createCollection("sales");
    await db.collection("sales").add({
      data: {
        region: "华东",
        city: "上海",
        sales: 11,
      },
    });
    await db.collection("sales").add({
      data: {
        region: "华东",
        city: "南京",
        sales: 11,
      },
    });
    await db.collection("sales").add({
      data: {
        region: "华南",
        city: "广州",
        sales: 22,
      },
    });
    await db.collection("sales").add({
      data: {
        region: "华南",
        city: "深圳",
        sales: 22,
      },
    });
    return {
      success: true,
    };
  } catch (e) {
    return {
      success: true,
      data: "create collection success",
    };
  }
};

const selectRecord = async () => {
  return await db.collection("sales").get();
};

const updateRecord = async (event) => {
  try {
    for (let i = 0; i < event.data.length; i++) {
      await db
        .collection("sales")
        .where({
          _id: event.data[i]._id,
        })
        .update({
          data: {
            sales: event.data[i].sales,
          },
        });
    }
    return {
      success: true,
      data: event.data,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e,
    };
  }
};

const insertRecord = async (event) => {
  try {
    const insertRecord = event.data;
    await db.collection("sales").add({
      data: {
        region: insertRecord.region,
        city: insertRecord.city,
        sales: Number(insertRecord.sales),
      },
    });
    return {
      success: true,
      data: event.data,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e,
    };
  }
};

const deleteRecord = async (event) => {
  try {
    await db
      .collection("sales")
      .where({
        _id: event.data._id,
      })
      .remove();
    return {
      success: true,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e,
    };
  }
};

const saveSensorData = async (event) => {
  try {
    const { nodes } = event.data;
    const timestamp = new Date();

    for (const node of nodes) {
      await db.collection("sensor_data").add({
        data: {
          nodeId: node.nodeId,
          timestamp: timestamp,
          gps: {
            valid: node.gps.valid,
            time: node.gps.time,
            latitude: node.gps.latitude,
            ns: node.gps.ns,
            longitude: node.gps.longitude,
            ew: node.gps.ew,
          },
          air: {
            valid: node.air.valid,
            co2: node.air.co2,
            ch2o: node.air.ch2o,
            tvoc: node.air.tvoc,
            pm25: node.air.pm25,
            pm10: node.air.pm10,
            temperature: node.air.temperature,
            humidity: node.air.humidity,
          },
          lastUpdateTime: node.lastUpdateTime,
        },
      });
    }

    return {
      success: true,
      message: "数据保存成功",
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e.message,
    };
  }
};

const getSensorHistory = async (event) => {
  try {
    const { nodeId, startTime, endTime, limit = 100 } = event.data || {};

    let query = db.collection("sensor_data");

    if (nodeId) {
      query = query.where({
        nodeId: nodeId,
      });
    }

    if (startTime) {
      query = query.where({
        timestamp: _.gte(new Date(startTime)),
      });
    }

    if (endTime) {
      query = query.where({
        timestamp: _.lte(new Date(endTime)),
      });
    }

    const result = await query.orderBy("timestamp", "desc").limit(limit).get();

    return {
      success: true,
      data: result.data,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e.message,
    };
  }
};

const getLatestSensorData = async () => {
  try {
    const latestData = {};

    for (let i = 1; i <= 3; i++) {
      const result = await db
        .collection("sensor_data")
        .where({
          nodeId: i,
        })
        .orderBy("timestamp", "desc")
        .limit(1)
        .get();

      if (result.data.length > 0) {
        latestData[i] = result.data[0];
      }
    }

    return {
      success: true,
      data: latestData,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e.message,
    };
  }
};

exports.main = async (event, context) => {
  switch (event.type) {
    case "getOpenId":
      return await getOpenId();
    case "getMiniProgramCode":
      return await getMiniProgramCode();
    case "createCollection":
      return await createCollection();
    case "selectRecord":
      return await selectRecord();
    case "updateRecord":
      return await updateRecord(event);
    case "insertRecord":
      return await insertRecord(event);
    case "deleteRecord":
      return await deleteRecord(event);
    case "saveSensorData":
      return await saveSensorData(event);
    case "getSensorHistory":
      return await getSensorHistory(event);
    case "getLatestSensorData":
      return await getLatestSensorData();
  }
};
