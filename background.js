/**
 * Service Worker background script.
 * 使用 chrome.storage.local 持久化多页提取任务的状态。
 *
 * 核心修复：
 * 1. Service Worker 中不可用 Blob / FileReader，改用 btoa() 生成 data URL
 * 2. 文件名后缀逻辑错误修复（原先永远生成 .txt 再用 replace 打补丁）
 * 3. 去重改用 Set，从 O(n²) 降为 O(1)
 * 4. 超时阈值从 15s 提升为 30s，避免慢网络误触发
 * 5. finishExtraction 中 task.isExtracting = false 同步写回 storage，
 *    防止 getTaskStatus 在下载完成前仍返回 isRunning: true
 */

// 超时自愈检测定时器（仅存在于当前 Service Worker 生命周期内）
const timeoutIntervals = {};

/**
 * 重置超时保护定时器。
 * 超过 30 秒没有任何页面上报数据，视为卡死，强制触发下载。
 */
function resetTaskTimeout(tabId) {
  if (timeoutIntervals[tabId]) clearTimeout(timeoutIntervals[tabId]);

  timeoutIntervals[tabId] = setTimeout(() => {
    chrome.storage.local.get(`task_${tabId}`, (data) => {
      const task = data[`task_${tabId}`];
      if (task && task.isExtracting) {
        console.warn(
          `[Background] Tab ${tabId} 超过 30 秒无响应，强制触发下载以挽救已抓取内容...`
        );
        finishExtraction(tabId);
      }
    });
  }, 30000); // 从 15s 改为 30s，为慢网络留出余量
}

// ─── 初始化 ───────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.get('keywords', (data) => {
    if (!data.keywords) {
      chrome.storage.sync.set({ keywords: '' }, () => {
        console.log('[Background] 已初始化默认配置（空关键词，匹配所有搜索结果页面）。');
      });
    }
  });
});

// ─── 消息监听 ─────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab ? sender.tab.id : message.tabId;

  // ── 启动多页抓取 ──────────────────────────────────────────
  if (message.action === 'startMultiPageExtraction') {
    const taskData = {
      isExtracting: true,
      maxPages: message.maxPages || 5,
      currentPage: 1,
      urls: [],     // 完整对象数组（用于最终导出）
      urlSet: [],   // 序列化存储的 URL 字符串集合（去重索引）
      format: message.format || 'txt',
      searchQuery: message.searchQuery || 'google_search'
    };

    chrome.storage.local.set({ [`task_${tabId}`]: taskData }, () => {
      resetTaskTimeout(tabId);
      chrome.tabs.sendMessage(tabId, { action: 'startPageScraping', taskInfo: taskData });
      sendResponse({ status: 'started' });
    });
  }

  // ── 接收一页数据 ──────────────────────────────────────────
  else if (message.action === 'pageScraped') {
    chrome.storage.local.get(`task_${tabId}`, (data) => {
      const task = data[`task_${tabId}`];
      if (!task || !task.isExtracting) {
        sendResponse({ status: 'ignored' });
        return;
      }

      resetTaskTimeout(tabId);

      // 用 Set 去重（O(1) 查找），task.urlSet 存已有 URL 字符串集合
      const existingSet = new Set(task.urlSet || []);
      const newItems = message.urls || [];
      let addedCount = 0;

      // task.urls 存完整对象数组（用于最终导出），task.urlSet 只存 URL 字符串
      if (!task.urls) task.urls = [];

      newItems.forEach(item => {
        if (!existingSet.has(item.url)) {
          existingSet.add(item.url);
          task.urls.push(item);
          addedCount++;
        }
      });

      // 同步 urlSet（转回数组以便 storage 序列化）
      task.urlSet = Array.from(existingSet);

      console.log(
        `[Background] Tab ${tabId} 第 ${task.currentPage} 页：新增 ${addedCount} 个，累计 ${task.urls.length} 个`
      );

      // 通知 Popup 进度（Popup 关闭时此消息会抛错，已 catch 忽略）
      chrome.runtime.sendMessage({
        action: 'extractionProgress',
        tabId,
        currentPage: task.currentPage,
        maxPages: task.maxPages,
        urlCount: task.urls.length
      }).catch(() => {});

      const hasNextPage = message.hasNextPage;
      const isDone = task.currentPage >= task.maxPages || !hasNextPage;

      if (isDone) {
        console.log(
          `[Background] 结束条件满足：第 ${task.currentPage}/${task.maxPages} 页，hasNextPage=${hasNextPage}`
        );
        chrome.storage.local.set({ [`task_${tabId}`]: task }, () => {
          finishExtraction(tabId, task);
          sendResponse({ status: 'finished' });
        });
      } else {
        task.currentPage += 1;
        chrome.storage.local.set({ [`task_${tabId}`]: task }, () => {
          sendResponse({ status: 'continue', nextPageNum: task.currentPage });
        });
      }
    });
  }

  // ── 手动停止 ──────────────────────────────────────────────
  else if (message.action === 'stopMultiPageExtraction') {
    chrome.storage.local.get(`task_${tabId}`, (data) => {
      const task = data[`task_${tabId}`];
      if (task) {
        task.isExtracting = false;
        chrome.storage.local.set({ [`task_${tabId}`]: task }, () => {
          if (task.urls && task.urls.length > 0) {
            finishExtraction(tabId, task);
          } else {
            chrome.storage.local.remove(`task_${tabId}`);
          }
          sendResponse({ status: 'stopped' });
        });
      } else {
        sendResponse({ status: 'not_running' });
      }
    });
  }

  // ── 查询任务状态 ──────────────────────────────────────────
  else if (message.action === 'getTaskStatus') {
    const queryTabId = (message.tabId === -1 && sender.tab) ? sender.tab.id : message.tabId;
    chrome.storage.local.get(`task_${queryTabId}`, (data) => {
      const task = data[`task_${queryTabId}`];
      if (task && task.isExtracting) {
        sendResponse({
          isRunning: true,
          currentPage: task.currentPage,
          maxPages: task.maxPages,
          urlCount: (task.urls || []).length
        });
      } else {
        sendResponse({ isRunning: false });
      }
    });
  }

  return true; // 保持异步消息通道
});

// ─── 完成抓取：生成文件并触发下载 ────────────────────────────

function finishExtraction(tabId, passedTask = null) {
  if (timeoutIntervals[tabId]) {
    clearTimeout(timeoutIntervals[tabId]);
    delete timeoutIntervals[tabId];
  }

  const handleTaskData = (task) => {
    if (!task) return;

    // 立即标记为非运行状态并写回，防止 getTaskStatus 在下载期间仍返回 isRunning: true
    task.isExtracting = false;
    chrome.storage.local.set({ [`task_${tabId}`]: task });

    const urls = task.urls || [];
    const { format, searchQuery } = task;

    // 通知 Popup 完成
    chrome.runtime.sendMessage({
      action: 'extractionFinished',
      tabId,
      urlCount: urls.length
    }).catch(() => {});

    if (urls.length === 0) {
      chrome.storage.local.remove(`task_${tabId}`);
      return;
    }

    // ── 生成 file 内容 ──────────────────────────────────────
    let content = '';
    let mimeType = 'text/plain;charset=utf-8';
    let fileExtension = 'txt';

    if (format === 'txt') {
      content = urls.map(item => item.url).join('\n');
      mimeType = 'text/plain;charset=utf-8';
      fileExtension = 'txt';
    } else if (format === 'csv') {
      const escape = s => `"${(s || '').replace(/"/g, '""')}"`;
      content = '\ufeff'; // UTF-8 BOM（Excel 友好）
      content += '标题,URL链接,来源类型\n';
      urls.forEach(item => {
        content += `${escape(item.title)},${escape(item.url)},${escape(item.type)}\n`;
      });
      mimeType = 'text/csv;charset=utf-8';
      fileExtension = 'csv';
    } else if (format === 'json') {
      content = JSON.stringify(urls, null, 2);
      mimeType = 'application/json;charset=utf-8';
      fileExtension = 'json';
    }

    // ── 文件名（修复：先确定 extension，再构造文件名）────────
    const safeQuery = (searchQuery || 'google_search')
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim()
      .slice(0, 80); // 防止文件名过长
    const dateStr = getFormattedDate();
    const fileName = `google_urls_${safeQuery}_${dateStr}.${fileExtension}`;

    // ── 生成 data URL（Service Worker 不支持 Blob/FileReader）─
    const dataUrl = contentToDataUrl(content, mimeType);

    chrome.downloads.download({ url: dataUrl, filename: fileName, saveAs: false }, (downloadId) => {
      if (chrome.runtime.lastError) {
        console.error('[Background] 下载出错:', chrome.runtime.lastError);
      } else {
        console.log(`[Background] 下载已启动，downloadId=${downloadId}，文件: ${fileName}`);
      }
      chrome.storage.local.remove(`task_${tabId}`);
    });
  };

  if (passedTask) {
    handleTaskData(passedTask);
  } else {
    chrome.storage.local.get(`task_${tabId}`, (data) => {
      handleTaskData(data[`task_${tabId}`]);
    });
  }
}

// ─── 工具函数 ─────────────────────────────────────────────────

/**
 * 将文本内容转换为 base64 data URL。
 * 使用 TextEncoder 正确处理多字节 Unicode（中文等），
 * 替代原来在 Service Worker 中不可用的 Blob + FileReader 方案。
 */
function contentToDataUrl(content, mimeType) {
  const bytes = new TextEncoder().encode(content);
  let binary = '';
  bytes.forEach(b => { binary += String.fromCharCode(b); });
  const base64 = btoa(binary);
  // 去掉 mimeType 中的 charset 部分，data URL 的 MIME 不需要它
  const cleanMime = mimeType.split(';')[0];
  return `data:${cleanMime};base64,${base64}`;
}

function getFormattedDate() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
}
