const API_BASE_URL = 'https://your-domain.example';
const DUST_DEVICE_ID = 'NBIOT_BC26';
const LORA_NODE_IDS = ['node_1', 'node_2', 'node_3', 'node_4', 'node_5', 'node_6', 'node_7'];

function parseTimeToMs(timeStr) {
  if (!timeStr) return null;
  let ts = Date.parse(timeStr);
  if (!isNaN(ts)) return ts;
  const normalized = timeStr.replace(/-/g, '/').replace(' ', 'T') + 'Z';
  ts = Date.parse(normalized);
  return isNaN(ts) ? null : ts;
}

Page({
  data: {
    currentDeviceType: 'dust',
    selectedNodeIndex: 0,
    loraNodeNames: ['节点1', '节点2', '节点3', '节点4', '节点5', '节点6', '节点7'],
    startDate: '',
    endDate: '',
    historyData: [],
    loading: false,
    reportInterval: 1800,
  },

  onLoad() {
    const now = new Date();
    const endDate = this.formatDate(now);
    const startDate = this.formatDate(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000));
    
    this.setData({
      startDate,
      endDate
    }, () => {
      this.searchData();
    });
  },

  formatDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  },

  goBack() {
    wx.navigateBack();
  },

  switchDeviceType(e) {
    const type = e.currentTarget.dataset.type;
    this.setData({
      currentDeviceType: type,
      selectedNodeIndex: 0,
      historyData: []
    });
  },

  onNodeChange(e) {
    const index = parseInt(e.detail.value);
    this.setData({ selectedNodeIndex: index });
  },

  onStartDateChange(e) {
    this.setData({ startDate: e.detail.value });
  },

  onEndDateChange(e) {
    this.setData({ endDate: e.detail.value });
  },

  searchData() {
    const startTime = new Date(this.data.startDate + ' 00:00:00').getTime();
    const endTime = new Date(this.data.endDate + ' 23:59:59').getTime();
    const deviceId = this.data.currentDeviceType === 'dust' ? DUST_DEVICE_ID : LORA_NODE_IDS[this.data.selectedNodeIndex];

    this.setData({ loading: true });

    wx.request({
      url: `${API_BASE_URL}/api/device/history`,
      data: {
        deviceId: deviceId,
        startTime: startTime,
        endTime: endTime,
      },
      success: (res) => {
        if (res.statusCode === 200 && res.data.status === 'ok') {
          this.setData({ historyData: res.data.data || [] });
        } else {
          this.setData({ historyData: [] });
        }
      },
      fail: () => {
        this.setData({ historyData: [] });
      },
      complete: () => {
        this.setData({ loading: false });
      }
    });
  },
});
