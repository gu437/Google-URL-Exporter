/**
 * Popup window script managing UI interaction and exporting logic.
 * 支持单页导出和多页深度导出（控制页面自动翻页抓取）。
 */

let extractedUrls = [];
let currentSearchQuery = '';
let activeTabId = null;

// 初始化页面
document.addEventListener('DOMContentLoaded', () => {
  loadConfig();
  checkCurrentTab();

  // 绑定保存配置按钮事件
  document.getElementById('save-config').addEventListener('click', saveConfig);

  // 绑定导出当前页按钮事件
  document.getElementById('export-btn').addEventListener('click', handleExportCurrent);

  // 绑定多页导出按钮事件
  document.getElementById('export-all-btn').addEventListener('click', handleExportAll);

  // 绑定停止多页抓取按钮事件
  document.getElementById('stop-export-btn').addEventListener('click', handleStopExport);

  // 监听后台进度上报
  chrome.runtime.onMessage.addListener((message) => {
    if (message.tabId !== activeTabId) return;

    if (message.action === 'extractionProgress') {
      updateProgressUI(message.currentPage, message.maxPages, message.urlCount);
    } else if (message.action === 'extractionFinished') {
      showExtractionFinishedUI(message.urlCount);
    }
  });
});

// 加载用户的关键词配置
function loadConfig() {
  chrome.storage.sync.get('keywords', (data) => {
    if (chrome.runtime.lastError) {
      showToast('加载配置失败');
      return;
    }
    if (data.keywords !== undefined) {
      document.getElementById('keywords').value = data.keywords;
    }
  });
}

// 保存用户的关键词配置
function saveConfig() {
  const keywordsVal = document.getElementById('keywords').value;
  chrome.storage.sync.set({ keywords: keywordsVal }, () => {
    if (chrome.runtime.lastError) {
      showToast('保存配置失败');
    } else {
      showToast('配置已保存，正在刷新规则...');
      checkCurrentTab();
    }
  });
}

// 检查当前活动标签页是否是谷歌搜索页且是否激活
function checkCurrentTab() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs.length === 0) return;
    
    const tab = tabs[0];
    activeTabId = tab.id;
    const statusMsg = document.getElementById('status-message');
    const controlPanel = document.getElementById('control-panel');
    
    const isGoogleSearch = tab.url && (
      tab.url.includes('google.com/search') ||
      tab.url.includes('google.com.hk/search') ||
      tab.url.includes('google.co.jp/search')
    );

    if (!isGoogleSearch) {
      statusMsg.innerText = '请在谷歌搜索页面中使用本扩展...';
      statusMsg.classList.remove('hidden');
      controlPanel.classList.add('hidden');
      return;
    }

    // 查询后台获取该 Tab 是否正处于提取状态中
    chrome.runtime.sendMessage({ action: 'getTaskStatus', tabId: activeTabId }, (statusResp) => {
      if (chrome.runtime.lastError) return;

      if (statusResp && statusResp.isRunning) {
        // 正在运行多页抓取任务，还原界面进度显示
        statusMsg.classList.add('hidden');
        controlPanel.classList.remove('hidden');
        toggleUIState(true);
        updateProgressUI(statusResp.currentPage, statusResp.maxPages, statusResp.urlCount);
      } else {
        // 未在进行任务，以正常模式向 content 检查激活情况
        chrome.tabs.sendMessage(activeTabId, { action: 'checkActive' }, (response) => {
          if (chrome.runtime.lastError) {
            statusMsg.innerText = '无法连接到搜索页面，请刷新页面后重试。';
            statusMsg.classList.remove('hidden');
            controlPanel.classList.add('hidden');
            return;
          }

          if (response && response.isActive) {
            currentSearchQuery = response.query || 'google_search';
            fetchUrlsFromTab(activeTabId);
          } else {
            statusMsg.innerText = `当前搜索词 "${response?.query || ''}" 未匹配激活规则`;
            statusMsg.classList.remove('hidden');
            controlPanel.classList.add('hidden');
          }
        });
      }
    });
  });
}

// 获取页面中提取到的所有 URL (仅当前页)
function fetchUrlsFromTab(tabId) {
  const statusMsg = document.getElementById('status-message');
  const controlPanel = document.getElementById('control-panel');
  const countSpan = document.getElementById('url-count');

  chrome.tabs.sendMessage(tabId, { action: 'getUrls' }, (response) => {
    if (chrome.runtime.lastError) {
      statusMsg.innerText = '获取URL失败，请刷新搜索页后重试。';
      statusMsg.classList.remove('hidden');
      controlPanel.classList.add('hidden');
      return;
    }

    if (response && response.urls) {
      extractedUrls = response.urls;
      countSpan.innerText = extractedUrls.length;

      if (extractedUrls.length > 0) {
        statusMsg.classList.add('hidden');
        controlPanel.classList.remove('hidden');
      } else {
        statusMsg.innerText = '未在页面中找到符合条件的URL链接。';
        statusMsg.classList.remove('hidden');
        controlPanel.classList.add('hidden');
      }
    } else {
      statusMsg.innerText = '提取URL失败。';
      statusMsg.classList.remove('hidden');
      controlPanel.classList.add('hidden');
    }
  });
}

// 导出当前页
function handleExportCurrent() {
  if (extractedUrls.length === 0) {
    showToast('无可导出的URL链接');
    return;
  }

  const format = document.querySelector('input[name="export-format"]:checked').value;
  const progressContainer = document.getElementById('progress-container');
  const progressBar = document.getElementById('progress-bar');
  const progressText = document.getElementById('progress-text');
  
  toggleUIState(true);
  progressContainer.classList.remove('hidden');
  progressBar.style.width = '0%';
  progressText.innerText = '正在生成导出文件...';

  let progress = 0;
  const interval = setInterval(() => {
    progress += 25;
    progressBar.style.width = `${progress}%`;
    
    if (progress >= 100) {
      clearInterval(interval);
      executeDownload(format, () => {
        progressText.innerText = '导出完成！';
        showToast('导出成功！');
        setTimeout(() => {
          progressContainer.classList.add('hidden');
          toggleUIState(false);
        }, 1500);
      });
    }
  }, 80);
}

// 启动多页深度导出
function handleExportAll() {
  const format = document.querySelector('input[name="export-format"]:checked').value;
  const maxPagesInput = document.getElementById('max-pages');
  let maxPages = parseInt(maxPagesInput.value, 10);
  
  if (isNaN(maxPages) || maxPages < 1) {
    maxPages = 5;
  }

  toggleUIState(true);
  
  const progressContainer = document.getElementById('progress-container');
  const progressBar = document.getElementById('progress-bar');
  const progressText = document.getElementById('progress-text');
  
  progressContainer.classList.remove('hidden');
  progressBar.style.width = '0%';
  progressText.innerText = '准备多页深度导出...';

  // 发送消息通知 background.js 开始循环翻页抓取
  chrome.runtime.sendMessage({
    action: 'startMultiPageExtraction',
    tabId: activeTabId,
    maxPages: maxPages,
    format: format,
    searchQuery: currentSearchQuery
  }, (response) => {
    if (chrome.runtime.lastError) {
      showToast('启动多页抓取失败');
      toggleUIState(false);
      progressContainer.classList.add('hidden');
      return;
    }
    showToast('已启动多页深度抓取，请保持当前网页为活动状态！');
  });
}

// 停止多页抓取任务
function handleStopExport() {
  chrome.runtime.sendMessage({
    action: 'stopMultiPageExtraction',
    tabId: activeTabId
  }, (response) => {
    if (chrome.runtime.lastError) {
      showToast('停止任务失败');
      return;
    }
    showToast('已人为终止。正在下载已提取的链接...');
  });
}

// 切换界面禁用与隐藏状态
function toggleUIState(isLoading) {
  document.getElementById('export-btn').disabled = isLoading;
  document.getElementById('export-all-btn').disabled = isLoading;
  document.getElementById('max-pages').disabled = isLoading;
  document.getElementById('keywords').disabled = isLoading;
  document.getElementById('save-config').disabled = isLoading;

  const stopBtn = document.getElementById('stop-export-btn');
  if (isLoading) {
    stopBtn.classList.remove('hidden');
  } else {
    stopBtn.classList.add('hidden');
  }
}

// 更新多页抓取状态与进度条
function updateProgressUI(currentPage, maxPages, urlCount) {
  const progressBar = document.getElementById('progress-bar');
  const progressText = document.getElementById('progress-text');
  const progressContainer = document.getElementById('progress-container');

  progressContainer.classList.remove('hidden');
  
  const percentage = Math.min(Math.round((currentPage / maxPages) * 100), 100);
  progressBar.style.width = `${percentage}%`;
  
  progressText.innerText = `正在处理第 ${currentPage}/${maxPages} 页，累计抓取 ${urlCount} 个链接...`;
}

// 多页抓取任务完成时界面更新
function showExtractionFinishedUI(totalCount) {
  const progressBar = document.getElementById('progress-bar');
  const progressText = document.getElementById('progress-text');
  
  progressBar.style.width = '100%';
  progressText.innerText = `深度导出完成！共导出 ${totalCount} 个 URL 链接。`;
  showToast(`导出成功，共 ${totalCount} 个链接！`);

  setTimeout(() => {
    document.getElementById('progress-container').classList.add('hidden');
    toggleUIState(false);
    // 任务结束后更新当前页数量显示
    checkCurrentTab();
  }, 2000);
}

// 本地直接下载当前页链接逻辑 (仅限单页导出使用 DOM 点击)
function executeDownload(format, callback) {
  try {
    let content = '';
    let mimeType = 'text/plain';
    let fileExtension = 'txt';

    const safeQuery = sanitizeFileName(currentSearchQuery);
    const dateStr = getFormattedDate();
    const fileName = `google_urls_${safeQuery}_${dateStr}.${fileExtension}`;

    if (format === 'txt') {
      content = extractedUrls.map(item => item.url).join('\n');
      mimeType = 'text/plain;charset=utf-8';
    } else if (format === 'csv') {
      content = '\ufeff'; // BOM
      content += '标题,URL链接,来源类型\n';
      extractedUrls.forEach(item => {
        const title = `"${item.title.replace(/"/g, '""')}"`;
        const url = `"${item.url.replace(/"/g, '""')}"`;
        const type = `"${item.type.replace(/"/g, '""')}"`;
        content += `${title},${url},${type}\n`;
      });
      mimeType = 'text/csv;charset=utf-8';
      fileExtension = 'csv';
    } else if (format === 'json') {
      content = JSON.stringify(extractedUrls, null, 2);
      mimeType = 'application/json;charset=utf-8';
      fileExtension = 'json';
    }

    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const actualFileName = fileName.replace(/\.txt$/, `.${fileExtension}`);

    const a = document.createElement('a');
    a.href = url;
    a.download = actualFileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    if (callback) callback();
  } catch (error) {
    console.error('导出失败:', error);
    showToast('导出失败，请重试');
    document.getElementById('progress-container').classList.add('hidden');
    toggleUIState(false);
  }
}

// 格式化当前日期为 MMDD_HHMM
function getFormattedDate() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const date = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  return `${month}${date}_${hours}${minutes}`;
}

// 清理非法文件名字符
function sanitizeFileName(str) {
  return str.replace(/[\\/:*?"<>|]/g, '_').trim();
}

// 显示 Toast 浮层提示
function showToast(message) {
  const toast = document.getElementById('toast');
  toast.innerText = message;
  toast.classList.remove('hidden');
  setTimeout(() => {
    toast.classList.add('hidden');
  }, 3000);
}
