Page({
  data: {
    userInfo: {
      avatar: '/images/icons/avatar.png',
      nickname: '用户',
      userId: '88888888'
    },
    showContactModal: false,
    showProfileModal: false,
    showSettingsModal: false,
    showAboutModal: false,
    tempProfileInfo: {
      avatar: '/images/icons/avatar.png',
      nickname: '用户',
      userId: '88888888'
    },
    settings: {
      darkMode: false,
      fontSizeIndex: 1,
      autoRefresh: true,
      refreshIntervalIndex: 1,
      notification: true,
      sound: false
    },
    fontSizeOptions: ['小', '标准', '大', '特大'],
    refreshIntervalOptions: ['5秒', '10秒', '30秒', '1分钟', '5分钟'],
    menuList: [
      {
        icon: '/images/icons/avatar.png',
        title: '个人信息',
        arrow: true,
        action: 'goToProfile'
      },
      {
        icon: '/images/icons/setting.svg',
        title: '系统设置',
        arrow: true,
        action: 'goToSettings'
      },
      {
        icon: '/images/icons/customer-service.svg',
        title: '联系开发者',
        arrow: true,
        action: 'contactDeveloper'
      },
      {
        icon: '/images/icons/question.svg',
        title: '帮助与反馈',
        arrow: true,
        action: 'goToHelp'
      }
    ]
  },

  onLoad() {

  },

  getUserInfo() {
    wx.getUserProfile({
      desc: '用于完善用户资料',
      success: (res) => {
        this.setData({
          'userInfo.avatar': res.userInfo.avatarUrl,
          'userInfo.nickname': res.userInfo.nickName
        });
      },
      fail: (err) => {
        console.log('获取用户信息失败', err);
      }
    });
  },

  goToProfile() {
    this.setData({
      showProfileModal: true,
      tempProfileInfo: {
        avatar: this.data.userInfo.avatar,
        nickname: this.data.userInfo.nickname,
        userId: this.data.userInfo.userId
      }
    });
  },

  hideProfileModal() {
    this.setData({
      showProfileModal: false
    });
  },

  chooseAvatar() {
    wx.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const tempFilePaths = res.tempFilePaths;
        console.log('选择的头像路径:', tempFilePaths[0]);
        this.setData({
          'tempProfileInfo.avatar': tempFilePaths[0]
        });
        console.log('临时信息更新后:', this.data.tempProfileInfo);
      },
      fail: (err) => {
        console.log('选择头像失败', err);
      }
    });
  },

  onNicknameInput(e) {
    this.setData({
      'tempProfileInfo.nickname': e.detail.value
    });
  },

  onUserIdInput(e) {
    this.setData({
      'tempProfileInfo.userId': e.detail.value
    });
  },

  saveProfileInfo() {
    const { tempProfileInfo } = this.data;
    
    // 验证输入
    if (!tempProfileInfo.nickname.trim()) {
      wx.showToast({
        title: '请输入昵称',
        icon: 'none'
      });
      return;
    }
    
    if (!tempProfileInfo.userId.trim()) {
      wx.showToast({
        title: '请输入用户ID',
        icon: 'none'
      });
      return;
    }
    
    // 保存信息
    console.log('保存的头像路径:', tempProfileInfo.avatar);
    
    // 确保头像路径正确更新
    const newUserInfo = {
      avatar: tempProfileInfo.avatar,
      nickname: tempProfileInfo.nickname,
      userId: tempProfileInfo.userId
    };
    
    this.setData({
      userInfo: newUserInfo,
      showProfileModal: false
    }, () => {
      // 在回调中检查数据是否更新成功
      console.log('更新后的userInfo:', this.data.userInfo);
    });
    
    wx.showToast({
      title: '保存成功',
      icon: 'success'
    });
  },

  goToSettings() {
    this.setData({
      showSettingsModal: true
    });
  },

  hideSettingsModal() {
    this.setData({
      showSettingsModal: false
    });
  },

  contactDeveloper() {
    this.setData({
      showContactModal: true
    });
  },

  hideContactModal() {
    this.setData({
      showContactModal: false
    });
  },

  stopPropagation() {
    // 阻止事件冒泡
  },

  // 系统设置相关方法
  onDarkModeChange(e) {
    this.setData({
      'settings.darkMode': e.detail.value
    });
    wx.showToast({
      title: e.detail.value ? '深色模式已开启' : '深色模式已关闭',
      icon: 'none'
    });
  },

  onFontSizeChange(e) {
    this.setData({
      'settings.fontSizeIndex': parseInt(e.detail.value)
    });
    wx.showToast({
      title: `字体大小：${this.data.fontSizeOptions[e.detail.value]}`,
      icon: 'none'
    });
  },

  onAutoRefreshChange(e) {
    this.setData({
      'settings.autoRefresh': e.detail.value
    });
    wx.showToast({
      title: e.detail.value ? '自动刷新已开启' : '自动刷新已关闭',
      icon: 'none'
    });
  },

  onRefreshIntervalChange(e) {
    this.setData({
      'settings.refreshIntervalIndex': parseInt(e.detail.value)
    });
    wx.showToast({
      title: `刷新间隔：${this.data.refreshIntervalOptions[e.detail.value]}`,
      icon: 'none'
    });
  },

  onNotificationChange(e) {
    this.setData({
      'settings.notification': e.detail.value
    });
    wx.showToast({
      title: e.detail.value ? '消息通知已开启' : '消息通知已关闭',
      icon: 'none'
    });
  },

  onSoundChange(e) {
    this.setData({
      'settings.sound': e.detail.value
    });
    wx.showToast({
      title: e.detail.value ? '声音提醒已开启' : '声音提醒已关闭',
      icon: 'none'
    });
  },

  clearCache() {
    wx.showModal({
      title: '清除缓存',
      content: '确定要清除应用缓存吗？这将删除所有本地存储的数据。',
      success: (res) => {
        if (res.confirm) {
          // 清除缓存逻辑
          wx.clearStorageSync();
          wx.showToast({
            title: '缓存已清除',
            icon: 'success'
          });
        }
      }
    });
  },

  showAbout() {
    this.setData({
      showAboutModal: true,
      showSettingsModal: false
    });
  },

  hideAboutModal() {
    this.setData({
      showAboutModal: false
    });
  },

  resetSettings() {
    wx.showModal({
      title: '重置设置',
      content: '确定要恢复默认设置吗？这将清除所有自定义配置。',
      success: (res) => {
        if (res.confirm) {
          this.setData({
            settings: {
              darkMode: false,
              fontSizeIndex: 1,
              autoRefresh: true,
              refreshIntervalIndex: 1,
              notification: true,
              sound: false
            }
          });
          wx.showToast({
            title: '设置已重置',
            icon: 'success'
          });
        }
      }
    });
  },

  goToHelp() {
    wx.showToast({
      title: '帮助与反馈',
      icon: 'none'
    });
  }
});
