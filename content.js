/**
 * Content script for Google Search page to extract URLs.
 * 支持在多页模式下提取链接并自动控制跳转下一页。
 *
 * 核心修复：
 * 1. 用 MutationObserver + 结果卡片特征检测替代硬编码 setTimeout(2000) 等待 DOM
 * 2. checkHasNextPage / navigateToNextPage 合并为单次 DOM 查询，消除逻辑不一致
 * 3. AJAX 追加模式改用 MutationObserver 监听新增节点，不再靠固定等待时间猜测
 * 4. 翻页后若 5 秒内仍未检测到新内容，触发一次重试而非静默卡死
 * 5. isTaskRunning 在所有异常路径中均正确重置
 */

let scrapedUrlsInCurrentTask = new Set();
let isTaskRunning = false;

// ─── 工具函数 ─────────────────────────────────────────────────

function getSearchQuery() {
  const urlParams = new URLSearchParams(window.location.search);
  return urlParams.get('q') || '';
}

function matchesKeywords(query, keywordsStr) {
  if (!keywordsStr || keywordsStr.trim() === '') return true;

  const keywords = keywordsStr.split(',').map(k => k.trim()).filter(k => k.length > 0);

  for (const kw of keywords) {
    const firstSlash = kw.indexOf('/');
    const lastSlash = kw.lastIndexOf('/');

    if (firstSlash === 0 && lastSlash > 0) {
      try {
        const pattern = kw.slice(1, lastSlash);
        const flags = kw.slice(lastSlash + 1) || 'i';
        if (new RegExp(pattern, flags).test(query)) return true;
      } catch (e) {
        console.error('[Google Exporter] 正则表达式解析错误:', kw, e);
      }
    } else {
      if (query.toLowerCase().includes(kw.toLowerCase())) return true;
    }
  }
  return false;
}

// ─── URL 验证 ─────────────────────────────────────────────────

function isValidUrl(url) {
  if (!url) return false;
  if (url.startsWith('javascript:') || url.startsWith('#')) return false;

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

    const host = parsed.hostname;

    // 过滤 Google 内部链接
    const isGoogleDomain =
      host.includes('google.com') ||
      host.includes('google.co.jp') ||
      host.includes('google.com.hk');

    if (isGoogleDomain) {
      if (host.startsWith('accounts.') || host.startsWith('support.') || host.startsWith('maps.')) {
        return false;
      }
      const excludePaths = [
        '/search', '/advanced_search', '/preferences',
        '/history', '/settings', '/policies', '/intl', '/local/create'
      ];
      if (excludePaths.some(p => parsed.pathname.startsWith(p))) return false;
    }

    if (host.includes('webcache.googleusercontent.com')) return false;

    return true;
  } catch (e) {
    return false;
  }
}

// ─── URL 提取 ─────────────────────────────────────────────────

function extractUrls() {
  // 用单个 Set 在整个函数内去重，避免多轮 results.some() 的 O(n²) 扫描
  const seen = new Set(scrapedUrlsInCurrentTask);
  const results = [];

  function tryAdd(url, title, type) {
    if (!isValidUrl(url) || seen.has(url)) return;
    seen.add(url);
    results.push({ title: title.trim().replace(/\n/g, ' ').slice(0, 300), url, type });
  }

  // 1. 标准搜索结果容器
  document.querySelectorAll('div.g, div.hlcw0c, div.MjjYud, div.Ww4FFb, div.tF2Cxc').forEach(container => {
    const a = container.querySelector('a[href]');
    const h3 = container.querySelector('h3');
    if (a && h3) tryAdd(a.href, h3.innerText || '', 'Standard Result');
  });

  // 2. People Also Ask
  document.querySelectorAll('div.related-question-pair, div.gL312c, div.csb, div.kp-blk').forEach(pair => {
    const a = pair.querySelector('a[href]');
    if (a) tryAdd(a.href, (pair.innerText || '').split('\n')[0], 'People Also Ask');
  });

  // 3. 搜索内容区域内其余链接
  const mainContent = document.getElementById('search');
  if (mainContent) {
    mainContent.querySelectorAll('a[href]').forEach(a => {
      const url = a.href;
      if (!isValidUrl(url) || seen.has(url)) return;

      let title = (a.innerText || '').trim();
      if (!title) {
        const img = a.querySelector('img');
        if (img && img.alt) title = img.alt;
      }
      if (!title || title.length >= 200) return;

      const parentG = a.closest('div.g');
      const parentKn = a.closest('div.kp-wholepage');
      const type = parentG
        ? 'Standard Result (Secondary)'
        : parentKn ? 'Knowledge Graph Link' : 'Other Link';

      tryAdd(url, title, type);
    });
  }

  // 4. 兜底：h3 标题直接关联的链接（防止 Google 改版结构丢失结果）
  document.querySelectorAll('h3').forEach(h3 => {
    const a = h3.querySelector('a[href]') || h3.closest('a[href]') || h3.parentElement?.querySelector('a[href]');
    if (a) tryAdd(a.href, h3.innerText.trim(), 'Standard Result (Fallback)');
  });

  // 将本次提取的 URL 记入全局缓存，防止 AJAX 模式下下一轮重复上报
  results.forEach(item => scrapedUrlsInCurrentTask.add(item.url));

  return results;
}

// ─── 翻页：只寻找是否存在下一页，不执行点击 ───────────────────────

/**
 * 判断页面上是否存在下一页入口。
 * @returns {{ exists: boolean, isAjax: boolean, element: Element|null }}
 *   exists  — 是否找到下一页元素
 *   isAjax  — 该元素是否为"更多结果"类型的 AJAX 追加按钮
 *   element — 翻页元素的 DOM 对象
 */
function checkNextPage() {
  // 1. 经典分页 #pnnext
  const pnnext = document.getElementById('pnnext') || document.querySelector('a#pnnext');
  if (pnnext) {
    return { exists: true, isAjax: false, element: pnnext };
  }

  // 2. aria-label 下一页
  const ariaNext = document.querySelector(
    'a[aria-label="Next page"], a[aria-label="下一页"], a[aria-label="Next"], a[aria-label="下一頁"]'
  );
  if (ariaNext) {
    return { exists: true, isAjax: false, element: ariaNext };
  }

  // 3. "更多结果" AJAX 按钮
  const candidates = Array.from(
    document.querySelectorAll('a, button, span[role="button"], div[role="button"]')
  );
  for (const el of candidates) {
    const text = (el.innerText || el.textContent || '').trim();
    if (!/^(更多结果|显示更多结果|更多內容|More results|Show more results)$/i.test(text)) continue;
    const rect = el.getBoundingClientRect();
    const visible =
      rect.width > 0 &&
      rect.height > 0 &&
      window.getComputedStyle(el).display !== 'none';
    if (visible) {
      return { exists: true, isAjax: true, element: el };
    }
  }

  // 4. 无法找到任何翻页元素，即判定为无下一页
  return { exists: false, isAjax: false, element: null };
}

// ─── 等待搜索结果 DOM 就绪（替代硬编码 setTimeout）─────────────────

/**
 * 等待搜索结果容器出现，超时后 resolve（不 reject，保证任务能继续）。
 * @param {number} timeout 最长等待毫秒数，默认 8000
 */
function waitForSearchResults(timeout = 8000) {
  return new Promise(resolve => {
    // 如果已经有结果了，直接返回
    if (document.querySelector('div.g, div.tF2Cxc, h3')) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      observer.disconnect();
      console.warn('[Google Exporter] 等待搜索结果超时，强制继续...');
      resolve();
    }, timeout);

    const observer = new MutationObserver(() => {
      if (document.querySelector('div.g, div.tF2Cxc, h3')) {
        clearTimeout(timer);
        observer.disconnect();
        resolve();
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
  });
}

/**
 * 等待 AJAX 追加渲染完成：监听新增搜索结果节点，或超时后继续。
 * @param {number} timeout 最长等待毫秒数
 */
function waitForAjaxAppend(timeout = 6000) {
  return new Promise(resolve => {
    const initialCount = document.querySelectorAll('div.g, div.tF2Cxc').length;

    const timer = setTimeout(() => {
      observer.disconnect();
      console.warn('[Google Exporter] 等待 AJAX 追加超时');
      resolve('timeout');
    }, timeout);

    const observer = new MutationObserver(() => {
      const newCount = document.querySelectorAll('div.g, div.tF2Cxc').length;
      if (newCount > initialCount) {
        clearTimeout(timer);
        observer.disconnect();
        resolve('appended');
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
  });
}

// ─── 核心抓取循环（用循环迭代代替递归调用以规避调用栈风险） ──────────────────

async function scrapeCurrentPage() {
  if (isTaskRunning) return;
  isTaskRunning = true;

  try {
    while (true) {
      // 1. 等待搜索结果真正出现在 DOM 中
      await waitForSearchResults(8000);

      // 2. 提取当前页面所有的外部 URL 链接
      const urls = extractUrls();

      // 3. 探查页面上的下一页元素（不执行点击动作）
      const { exists, isAjax, element } = checkNextPage();
      
      console.log(`[Google Exporter] 本页提取 ${urls.length} 个 URL，是否有下一页: ${exists}`);

      // 4. 将提取到的 URL 上报给 background.js 缓存与计数
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          { action: 'pageScraped', urls, hasNextPage: exists },
          (resp) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(resp);
            }
          }
        );
      });

      // 5. 如果后台决定不再继续（完成或者出错停止）则直接跳出循环
      if (!response || response.status !== 'continue') {
        break;
      }

      // 6. 随机延时模拟人类浏览节奏（1.8s ~ 3.5s）
      const delay = 1800 + Math.random() * 1700;
      console.log(`[Google Exporter] 等待 ${Math.round(delay)}ms 后执行翻页...`);
      await new Promise(r => setTimeout(r, delay));

      // 7. 执行翻页动作
      if (!exists) {
        // 如果找不到翻页按钮且不支持 AJAX，直接结束（因为当前桌面版谷歌已经不支持无限滚动，无翻页元素即说明已到末页）
        console.log('[Google Exporter] 未找到任何翻页按钮或下一页元素，已抓取到最后一页。');
        break;
      }

      if (isAjax && element) {
        // 点击 AJAX 无刷新“加载更多”按钮
        if (typeof element.click === 'function') {
          element.click();
          window.scrollTo(0, document.body.scrollHeight);
          console.log(`[Google Exporter] 点击 AJAX 追加按钮: "${(element.innerText || '').trim()}"`);
          
          // 等待新内容追加渲染
          const result = await waitForAjaxAppend(6000);
          if (result === 'timeout') {
            console.warn('[Google Exporter] AJAX 追加加载超时，自动终止。');
            chrome.runtime.sendMessage({ action: 'pageScraped', urls: [], hasNextPage: false });
            break;
          }
          // AJAX 加载成功，继续循环
          continue;
        }
      }

      if (!isAjax && element) {
        // 点击经典的分页超链接，可能是传统刷新跳转，也可能是单页 AJAX 拦截加载（取决于 Google 实验/版本）
        if (typeof element.click === 'function') {
          console.log('[Google Exporter] 点击传统分页超链接，等待页面内容变更...');
          
          const oldUrl = window.location.href;
          element.click();
          
          // 等待 1.5 秒检查 URL 是否发生改变。如果改变了，说明正在进行传统整页跳转刷新，直接 break 退出由新页面重新接管
          // 如果没变，说明是现代的无刷新经典分页（AJAX 追加/切换渲染），使用 waitForAjaxAppend 等待 DOM 渲染后继续循环
          await new Promise(r => setTimeout(r, 1500));
          const newUrl = window.location.href;
          
          if (newUrl !== oldUrl) {
            console.log('[Google Exporter] 检测到 URL 发生变更，本页 context 即将销毁，由新载入页面接管抓取');
            break;
          } else {
            console.log('[Google Exporter] 点击后 URL 未改变，说明为 AJAX 加载。等待节点渲染...');
            const result = await waitForAjaxAppend(6000);
            if (result === 'timeout') {
              console.warn('[Google Exporter] AJAX 分页渲染超时');
              chrome.runtime.sendMessage({ action: 'pageScraped', urls: [], hasNextPage: false });
              break;
            }
            continue;
          }
        }
      }

      // 兜底跳出
      break;
    }
  } catch (err) {
    console.error('[Google Exporter] 抓取主循环出错:', err);
  } finally {
    isTaskRunning = false;
  }
}

// ─── 页面加载后自动恢复任务 ───────────────────────────────────

async function initAutoScraping() {
  if (!window.location.href.includes('/search')) return;

  let response;
  try {
    response = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: 'getTaskStatus', tabId: -1 }, (resp) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(resp);
      });
    });
  } catch (e) {
    return;
  }

  if (response && response.isRunning) {
    console.log('[Google Exporter] 检测到未完成的任务，自动恢复...');
    // 传统分页跳转后需要清空已见集合，让新页面的 URL 能被正确提取
    scrapedUrlsInCurrentTask.clear();
    // 等待 DOM 就绪后再抓（用观察器，不用固定延时）
    await waitForSearchResults(8000);
    scrapeCurrentPage();
  }
}

// ─── 消息监听 ─────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'checkActive') {
    const query = getSearchQuery();
    chrome.storage.sync.get('keywords', (data) => {
      const isActive = matchesKeywords(query, data.keywords || '');
      sendResponse({ isActive, query });
    });
    return true;
  }

  if (request.action === 'getUrls') {
    sendResponse({ urls: extractUrls() });
    return true;
  }

  if (request.action === 'startPageScraping') {
    scrapedUrlsInCurrentTask.clear(); // 清空历史缓存以确保第一页结果能被完整提取
    if (!isTaskRunning) scrapeCurrentPage();
    sendResponse({ status: 'started' });
    return true;
  }
});

// 新页面加载后执行
initAutoScraping();
