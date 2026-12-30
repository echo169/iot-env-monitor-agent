const API_BASE_URL = 'https://your-domain.example';
// 智能体走 nginx 反代（/api/agent/ -> 127.0.0.1:3001）。
// 不要直连 :3001：服务端 AGENT_HOST=127.0.0.1 时该端口不对外，真机/工具都会连接被拒。
const AGENT_API_URL = 'https://your-domain.example';
const DUST_DEVICE_ID = 'NBIOT_BC26';
const LORA_NODE_IDS = ['node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'];
const REPORT_TOLERANCE_FACTOR = 2;   // 容错系数
const EMPTY_LORA_NODE = { id: '', name: '', online: false, data: {} };
const FORCE_DUST_ONLINE_FOR_DEBUG = false;

function parseTimeToMs(timeStr) {
  if (!timeStr) return null;
  let ts = Date.parse(timeStr);
  if (!isNaN(ts)) return ts;
  const normalized = timeStr.replace(/-/g, '/').replace(' ', 'T') + 'Z';
  ts = Date.parse(normalized);
  return isNaN(ts) ? null : ts;
}

function resolveDeviceTimestamp(data) {
  if (!data) return null;
  const candidates = [
    data.created_at,
    data.lastUpdateTime,
    data.updated_at,
    data.timestamp,
    data.time,
  ];

  for (const candidate of candidates) {
    const ts = parseTimeToMs(candidate);
    if (ts) return ts;
  }
  return null;
}

Page({
  data: {
    // 设备类型: 'dust' 或 'lora'
    currentDeviceType: 'dust',
    sectionTitle: '监测站',
    sectionSubTitle: '点击查看完整环境参数',
    showGatewaySummary: false,
    loadingClass: '',
    receivingClass: '',
    receivingStatusText: '等待连接',
    receiveControlIcon: '▶',
    receiveControlText: '开始接收',
    dustTypeClass: 'active',
    loraTypeClass: '',
    dustNodeCardClass: 'offline-card',
    dustNodeStatusClass: 'offline',
    dustNodeStatusText: '离线',
    chatSendClass: '',
    intervalButtonClass: '',

    // 工地扬尘设备数据
    dustDevice: {
      temperature: '--', humidity: '--', noise: '--', pm25: '--', pm10: '--',
      pressure: '--', wind_speed: '--', wind_direction: '--', created_at: '', online: true,
    },

    // LoRa 节点数据
    loraNodes: [
      { id: 'node_1', name: 'LoRa 节点 1', online: false, data: {}, cardClass: 'offline-card', statusClass: 'offline', statusText: '离线' },
      { id: 'node_2', name: 'LoRa 节点 2', online: false, data: {}, cardClass: 'offline-card', statusClass: 'offline', statusText: '离线' },
      { id: 'node_3', name: 'LoRa 节点 3', online: false, data: {}, cardClass: 'offline-card', statusClass: 'offline', statusText: '离线' },
      { id: 'node_4', name: 'LoRa 节点 4', online: false, data: {}, cardClass: 'offline-card', statusClass: 'offline', statusText: '离线' },
      { id: 'node_5', name: 'LoRa 节点 5', online: false, data: {}, cardClass: 'offline-card', statusClass: 'offline', statusText: '离线' },
      { id: 'node_6', name: 'LoRa 节点 6', online: false, data: {}, cardClass: 'offline-card', statusClass: 'offline', statusText: '离线' },
      { id: 'node_7', name: 'LoRa 节点 7', online: false, data: {}, cardClass: 'offline-card', statusClass: 'offline', statusText: '离线' },
    ],

    connectionStatus: '等待连接',
    lastUpdateTime: '--:--:--',
    loading: false,
    selectedNodeIndex: 0, // 对于 dust 只有 0，对于 lora 为 0..6
    selectedLoraNode: EMPTY_LORA_NODE,
    detailTitle: '工地扬尘监测站',
    detailStatusClass: 'offline',
    detailStatusText: '离线',
    detailCreatedAt: '',
    hasDetailCreatedAt: false,
    selectedNodeHealth: { alerts: [] },
    hasSelectedNodeHealth: false,
    selectedNodeHealthClass: 'warning',
    selectedSwitchStates: [
      { label: '开关1', text: '关', className: 'off' },
      { label: '开关2', text: '关', className: 'off' },
      { label: '开关3', text: '关', className: 'off' },
      { label: '开关4', text: '关', className: 'off' },
    ],
    showNodeDetail: false,
    isReceiving: false,
    reportInterval: 1800,          
    reportIntervalText: '30分钟',
    intervalOptions: [
      { value: 0, text: '暂停', className: '' },
      { value: 30, text: '30秒', className: '' },
      { value: 60, text: '1分钟', className: '' },
      { value: 1800, text: '30分钟', className: 'active' },
      { value: 2700, text: '45分钟', className: '' },
      { value: 3600, text: '1小时', className: '' },
    ],
    showIntervalModal: false,
    cloudTimer: null,
    lastReceiveTime: 0,
    isRequesting: false,

    // 智能体相关
    gatewaySummary: null,
    nodeHealth: {},
    showChatModal: false,
    chatInput: '',
    chatMessages: [
      { id: 1, role: 'assistant', content: '您好，我是物联网智能助手。可以问我节点在线情况、环境参数异常或网关概览。' }
    ],
    chatLoading: false,
    lastMessageId: 'msg-1',
  },

  onLoad() {
    this.refreshDerivedState();
    this.fetchLatestData();
    this.fetchGatewaySummary();
  },

  onShow() {
    if (this.data.isReceiving && !this.data.cloudTimer) {
      this.startPolling();
    }
  },

  onHide() {
    this.stopPolling();
  },

  onUnload() {
    this.stopPolling();
  },

  switchDeviceType(e) {
    const type = e.currentTarget.dataset.type;
    if (this.data.currentDeviceType === type) return;
    this.setData({ 
      currentDeviceType: type,
      selectedNodeIndex: 0,
      showNodeDetail: false
    }, () => {
      this.refreshDerivedState();
      this.fetchLatestData();
    });
  },

  toggleDataReceive() {
    const isReceiving = !this.data.isReceiving;
    this.setData({ isReceiving });
    this.refreshDerivedState();

    if (isReceiving) {
      this.startPolling();
      wx.showToast({ title: '开始接收数据', icon: 'success' });
    } else {
      this.stopPolling();
      wx.showToast({ title: '停止接收数据', icon: 'none' });
    }
  },

  startPolling() {
    this.stopPolling();
    this.fetchLatestData();
    const timer = setInterval(() => {
      if (!this.data.isRequesting) {
        this.fetchLatestData();
      }
    }, 5000); 
    this.setData({ cloudTimer: timer });
  },

  stopPolling() {
    if (this.data.cloudTimer) {
      clearInterval(this.data.cloudTimer);
      this.setData({ cloudTimer: null });
    }
  },

  getOnlineThreshold() {
    const intervalSec = this.data.reportInterval;
    if (intervalSec <= 0) {
      return 24 * 3600 * 1000;    
    }
    return intervalSec * 1000 * REPORT_TOLERANCE_FACTOR;
  },

  formatIntervalText(intervalSec) {
    if (intervalSec === 0) return '暂停';
    return intervalSec < 60 ? `${intervalSec}秒` : `${intervalSec / 60}分钟`;
  },

  buildSwitchStates(data = {}) {
    return [1, 2, 3, 4].map(index => {
      const isOn = !!data[`sw${index}`];
      return {
        label: `开关${index}`,
        text: isOn ? '开' : '关',
        className: isOn ? 'on' : 'off',
      };
    });
  },

  buildIntervalOptions(activeValue) {
    return [
      { value: 0, text: '暂停' },
      { value: 30, text: '30秒' },
      { value: 60, text: '1分钟' },
      { value: 1800, text: '30分钟' },
      { value: 2700, text: '45分钟' },
      { value: 3600, text: '1小时' },
    ].map(item => ({
      ...item,
      className: item.value === activeValue ? 'active' : '',
    }));
  },

  normalizeDustDeviceData(deviceData) {
    return {
      ...deviceData,
      online: FORCE_DUST_ONLINE_FOR_DEBUG ? true : deviceData.online,
    };
  },

  refreshDerivedState(extra = {}) {
    const isDust = this.data.currentDeviceType === 'dust';
    const loraNodes = this.data.loraNodes.map(node => ({
      ...node,
      cardClass: node.online ? 'online-card' : 'offline-card',
      statusClass: node.online ? 'online' : 'offline',
      statusText: node.online ? '在线' : '离线',
    }));
    const selectedLoraNode = loraNodes[this.data.selectedNodeIndex] || EMPTY_LORA_NODE;
    const selectedNodeHealth = !isDust && selectedLoraNode.id
      ? (this.data.nodeHealth[selectedLoraNode.id] || { alerts: [] })
      : { alerts: [] };
    const currentData = isDust ? this.data.dustDevice : (selectedLoraNode.data || {});
    const online = isDust ? !!this.data.dustDevice.online : !!selectedLoraNode.online;
    const detailCreatedAt = currentData.created_at || '';

    this.setData({
      loraNodes,
      sectionTitle: isDust ? '监测站' : '节点列表',
      sectionSubTitle: isDust ? '点击查看完整环境参数' : '共 7 个采集节点',
      showGatewaySummary: !!this.data.gatewaySummary && !isDust,
      loadingClass: this.data.loading ? 'spinning' : '',
      receivingClass: this.data.isReceiving ? 'active receiving' : '',
      receivingStatusText: this.data.isReceiving ? '实时接收中' : this.data.connectionStatus,
      receiveControlIcon: this.data.isReceiving ? '⏸' : '▶',
      receiveControlText: this.data.isReceiving ? '停止接收' : '开始接收',
      dustTypeClass: isDust ? 'active' : '',
      loraTypeClass: isDust ? '' : 'active',
      dustNodeCardClass: this.data.dustDevice.online ? 'online-card' : 'offline-card',
      dustNodeStatusClass: this.data.dustDevice.online ? 'online' : 'offline',
      dustNodeStatusText: this.data.dustDevice.online ? '在线' : '离线',
      chatSendClass: this.data.chatInput ? 'active' : '',
      selectedLoraNode,
      intervalButtonClass: isDust ? '' : 'disabled',
      detailTitle: isDust ? '工地扬尘监测站' : (selectedLoraNode.name || 'LoRa 节点'),
      detailStatusClass: online ? 'online' : 'offline',
      detailStatusText: online ? '在线' : '离线',
      detailCreatedAt,
      hasDetailCreatedAt: !!detailCreatedAt,
      selectedNodeHealth,
      hasSelectedNodeHealth: !isDust && !!selectedNodeHealth.healthSummary,
      selectedNodeHealthClass: selectedNodeHealth.online ? 'healthy' : 'warning',
      selectedSwitchStates: this.buildSwitchStates(selectedLoraNode.data),
      intervalOptions: this.buildIntervalOptions(this.data.reportInterval),
      ...extra,
    });
  },

  fetchLatestData() {
    if (this.data.isRequesting) return;
    this.setData({ isRequesting: true, loading: true });

    if (this.data.currentDeviceType === 'dust') {
      this.fetchDustData();
    } else {
      this.fetchAllLoraData();
      this.fetchGatewaySummary(); // 切换到 LoRa 时也刷新概览
    }
  },

  fetchGatewaySummary() {
    wx.request({
      url: `${AGENT_API_URL}/api/agent/summarizeGatewayStatus`,
      method: 'GET',
      success: (res) => {
        if (res.statusCode === 200 && res.data.status === 'ok') {
          this.setData({ gatewaySummary: res.data }, () => {
            this.refreshDerivedState();
          });
        }
      }
    });
  },

  fetchNodeHealth(nodeId) {
    wx.request({
      url: `${AGENT_API_URL}/api/agent/analyzeNodeHealth`,
      data: { nodeId },
      method: 'GET',
      success: (res) => {
        if (res.statusCode === 200 && res.data.status === 'ok') {
          const nodeHealth = { ...this.data.nodeHealth };
          nodeHealth[nodeId] = res.data;
          this.setData({ nodeHealth }, () => {
            this.refreshDerivedState();
          });
        }
      }
    });
  },

  fetchDustData() {
    wx.request({
      url: `${API_BASE_URL}/api/device/latest`,
      data: { deviceId: DUST_DEVICE_ID },
      method: 'GET',
      timeout: 8000,
      success: (res) => {
        if (res.statusCode === 200 && res.data && res.data.status === 'ok') {
          const data = res.data;
          const { dustDevice, timeStr } = this.processDeviceData(data);
          this.setData({
            dustDevice: this.normalizeDustDeviceData(dustDevice),
            connectionStatus: '云端已连接',
            lastUpdateTime: timeStr,
            lastReceiveTime: Date.now(),
          }, () => {
            this.refreshDerivedState();
          });
        }
      },
      fail: (err) => {
        console.error('获取Dust数据失败:', err);
        this.setData({
          connectionStatus: '连接失败',
          dustDevice: this.normalizeDustDeviceData(this.data.dustDevice),
        });
      },
      complete: () => {
        this.setData({ loading: false, isRequesting: false });
      }
    });
  },

  fetchAllLoraData() {
    const promises = LORA_NODE_IDS.map(id => {
      return new Promise((resolve) => {
        wx.request({
          url: `${AGENT_API_URL}/api/agent/getLatestNodeData`,
          data: { nodeId: id },
          method: 'GET',
          timeout: 5000,
          success: (res) => {
            if (res.statusCode === 200 && res.data && res.data.status === 'ok') {
              resolve({ id, data: res.data });
            } else {
              resolve({ id, data: null });
            }
          },
          fail: () => resolve({ id, data: null })
        });
      });
    });

    Promise.all(promises).then(results => {
      const newLoraNodes = this.data.loraNodes.map(node => {
        const result = results.find(r => r.id === node.id);
        if (result && result.data) {
          const { deviceData, online } = this.processDeviceData(result.data);
          return { ...node, online, data: deviceData };
        }
        return { ...node, online: false };
      });

      this.setData({
        loraNodes: newLoraNodes,
        connectionStatus: '云端已连接',
        lastUpdateTime: new Date().toLocaleTimeString(),
        loading: false,
        isRequesting: false
      }, () => {
        this.refreshDerivedState();
      });
    });
  },

  processDeviceData(data) {
    const dataTimeMs = resolveDeviceTimestamp(data);
    const now = Date.now();
    const threshold = this.getOnlineThreshold();
    const explicitOnline = typeof data.online === 'boolean'
      ? data.online
      : (typeof data.isOnline === 'boolean' ? data.isOnline : null);
    const computedOnline = dataTimeMs ? (now - dataTimeMs) < threshold : false;
    const online = explicitOnline !== null ? explicitOnline : computedOnline;

    let timeStr = '--:--:--';
    let createdDisplay = '';
    if (dataTimeMs) {
      const date = new Date(dataTimeMs);
      const hours = String(date.getHours()).padStart(2, '0');
      const minutes = String(date.getMinutes()).padStart(2, '0');
      const seconds = String(date.getSeconds()).padStart(2, '0');
      timeStr = `${hours}:${minutes}:${seconds}`;
      createdDisplay = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${hours}:${minutes}:${seconds}`;
    }

    const deviceData = {
      ...data,
      temperature: data.temperature !== undefined ? Number(data.temperature).toFixed(1) : '--',
      humidity: data.humidity !== undefined ? Number(data.humidity).toFixed(1) : '--',
      co2: data.co2 !== undefined ? Number(data.co2).toFixed(1) : '--',
      ch2o: data.ch2o !== undefined ? Number(data.ch2o).toFixed(0) : '--',
      tvoc: data.tvoc !== undefined ? Number(data.tvoc).toFixed(0) : '--',
      pm25: data.pm25 !== undefined ? Number(data.pm25).toFixed(1) : '--',
      pm10: data.pm10 !== undefined ? Number(data.pm10).toFixed(1) : '--',
      adc1: data.adc1 !== undefined ? Number(data.adc1).toFixed(2) : '--',
      adc2: data.adc2 !== undefined ? Number(data.adc2).toFixed(2) : '--',
      adc3: data.adc3 !== undefined ? Number(data.adc3).toFixed(2) : '--',
      sw1: data.sw1,
      sw2: data.sw2,
      sw3: data.sw3,
      sw4: data.sw4,
      created_at: createdDisplay || data.lastUpdateTime || data.created_at || '',
      online: online,
    };

    return { dustDevice: deviceData, deviceData, online, timeStr };
  },

  refreshData() {
    this.fetchLatestData();
    wx.showToast({ title: '刷新中', icon: 'loading', duration: 800 });
  },

  selectNode(e) {
    const index = parseInt(e.currentTarget.dataset.index);
    const nodeId = this.data.currentDeviceType === 'lora' ? this.data.loraNodes[index].id : null;
    
    this.setData({ 
      selectedNodeIndex: index,
      showNodeDetail: true 
    }, () => {
      this.refreshDerivedState();
    });

    if (nodeId) {
      this.fetchNodeHealth(nodeId);
    }
  },

  hideNodeDetail() {
    this.setData({ showNodeDetail: false });
  },

  showIntervalModal() {
    if (this.data.currentDeviceType !== 'dust') {
      wx.showToast({ title: '仅扬尘设备支持设置', icon: 'none' });
      return;
    }
    this.setData({ showIntervalModal: true });
  },

  hideIntervalModal() {
    this.setData({ showIntervalModal: false });
  },

  // 智能助手相关方法
  showChatModal() {
    this.setData({ showChatModal: true });
  },

  hideChatModal() {
    this.setData({ showChatModal: false });
  },

  onChatInput(e) {
    this.setData({
      chatInput: e.detail.value,
      chatSendClass: e.detail.value ? 'active' : '',
    });
  },

  sendChatMessage() {
    const input = this.data.chatInput.trim();
    if (!input || this.data.chatLoading) return;

    const userMsg = { id: Date.now(), role: 'user', content: input };
    const newMessages = [...this.data.chatMessages, userMsg];
    
    this.setData({
      chatMessages: newMessages,
      chatInput: '',
      chatSendClass: '',
      chatLoading: true,
      lastMessageId: `msg-${userMsg.id}`
    });

    wx.request({
      url: `${AGENT_API_URL}/api/agent/chat`,
      method: 'POST',
      data: { userInput: input },
      success: (res) => {
        if (res.statusCode === 200 && res.data.status === 'ok') {
          const assistantMsg = { id: Date.now() + 1, role: 'assistant', content: res.data.answer };
          this.setData({
            chatMessages: [...this.data.chatMessages, assistantMsg],
            lastMessageId: `msg-${assistantMsg.id}`
          });
        } else {
          const errorMsg = { id: Date.now() + 1, role: 'assistant', content: '抱歉，智能助手暂时无法回答，请稍后再试。' };
          this.setData({
            chatMessages: [...this.data.chatMessages, errorMsg],
            lastMessageId: `msg-${errorMsg.id}`
          });
        }
      },
      fail: () => {
        const errorMsg = { id: Date.now() + 1, role: 'assistant', content: '网络连接失败，请检查您的网络设置。' };
        this.setData({
          chatMessages: [...this.data.chatMessages, errorMsg],
          lastMessageId: `msg-${errorMsg.id}`
        });
      },
      complete: () => {
        this.setData({ chatLoading: false });
      }
    });
  },

  setInterval(e) {
    if (this.data.currentDeviceType !== 'dust') {
      this.setData({ showIntervalModal: false });
      wx.showToast({ title: '仅扬尘设备支持设置', icon: 'none' });
      return;
    }

    const intervalSec = parseInt(e.currentTarget.dataset.interval);
    const that = this;
    const deviceId = DUST_DEVICE_ID; 
    const url = `${API_BASE_URL}/api/device/control`;
    const data = { deviceId: deviceId, command: 'set_interval', value: intervalSec };

    wx.request({
      url: url,
      method: 'POST',
      data: data,
      success: (res) => {
        if (res.statusCode === 200 && res.data.status === 'ok') {
          that.setData({
            reportInterval: intervalSec,
            reportIntervalText: that.formatIntervalText(intervalSec),
            showIntervalModal: false,
          }, () => {
            that.refreshDerivedState();
          });
          
          let text = intervalSec === 0 ? '暂停上报' : (intervalSec < 60 ? intervalSec + '秒' : (intervalSec / 60) + '分钟');
          wx.showToast({ title: '已设为' + text, icon: 'success' });
        } else {
          wx.showToast({ title: '设置失败', icon: 'none' });
        }
      },
      fail: () => {
        wx.showToast({ title: '网络错误', icon: 'none' });
      }
    });
  },

  stopPropagation() {},
});
