// 透過 DevTools Protocol 截圖。Node 內建 WebSocket，不需要任何依賴。
//
// 為什麼不用 `chrome --screenshot`：Windows 上的瀏覽器視窗有最小寬度，
// `--window-size=375,812` 實際拿到的版面視窗是 512px，然後把 512 寬的畫面
// 裁切成 375 寬的 PNG。看起來就像整頁水平溢出 —— 但頁面是好的，說謊的是工具。
// 實測：探針頁在 --window-size=375 下自報 clientWidth=512。
//
// Emulation.setDeviceMetricsOverride 設的是版面視窗，不受視窗最小尺寸限制。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_CMD_TIMEOUT_MS = 30000;
const LAUNCH_TIMEOUT_MS = 15000;
const LOAD_TIMEOUT_MS = 10000;

const BG_ONLY_CSS =
  'body > *:not(.bg-fixed, .decor-arc, .decor-grit, .edge-code){display:none !important}';
const NO_TRANSITION_CSS =
  '*,*::before,*::after{transition:none!important;animation:none!important}';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 追蹤所有由本模組啟動的 Chrome 與其暫存設定檔目錄，確保異常中斷也不會殘留。
const activeBrowsers = new Set();
let signalHandlersInstalled = false;

let shuttingDown = null;

function cleanupAllSync() {
  for (const entry of activeBrowsers) {
    try { entry.proc.kill('SIGKILL'); } catch { /* ignore */ }
    try { rmSync(entry.userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  activeBrowsers.clear();
}

function cleanupAllAndExit(code) {
  if (shuttingDown) return;
  shuttingDown = (async () => {
    const entries = [...activeBrowsers];
    await Promise.all(entries.map(async entry => {
      if (entry.proc.exitCode === null && entry.proc.signalCode === null) {
        const exited = new Promise(resolve => entry.proc.once('exit', resolve));
        try { entry.proc.kill('SIGTERM'); } catch { /* ignore */ }
        const killTimer = setTimeout(() => {
          try { entry.proc.kill('SIGKILL'); } catch { /* ignore */ }
        }, 1200);
        killTimer.unref?.();
        await Promise.race([exited, sleep(2000)]);
        clearTimeout(killTimer);
      }
      try {
        rmSync(entry.userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
        activeBrowsers.delete(entry);
      } catch { /* retry in sync exit handler */ }
    }));
    process.exit(code);
  })();
}

function onSigInt() { cleanupAllAndExit(130); }
function onSigTerm() { cleanupAllAndExit(143); }

function ensureSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('exit', cleanupAllSync);
}

function maybeRemoveSignalHandlers() {
  if (!signalHandlersInstalled || activeBrowsers.size > 0) return;
  signalHandlersInstalled = false;
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
  process.off('exit', cleanupAllSync);
}

/** 支援 sessionId（flatten target）與指令逾時的極簡 CDP 用戶端。 */
function createCDPClient(ws, defaultTimeoutMs = DEFAULT_CMD_TIMEOUT_MS) {
  let id = 0;
  let closed = false;
  const pending = new Map();
  const listeners = new Map();

  const failAll = err => {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
    for (const set of listeners.values()) {
      for (const fn of set) fn(null, err);
    }
    listeners.clear();
  };

  ws.addEventListener('message', ev => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`${msg.error.message}（${JSON.stringify(msg.error)}）`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) {
      const key = `${msg.sessionId || ''}:${msg.method}`;
      const set = listeners.get(key);
      if (set) {
        for (const fn of [...set]) fn(msg.params, null);
      }
    }
  });

  ws.addEventListener('close', () => failAll(new Error('CDP WebSocket 連線已關閉')));
  ws.addEventListener('error', () => failAll(new Error('CDP WebSocket 發生錯誤')));

  function send(method, params = {}, sessionId = undefined, timeoutMs = defaultTimeoutMs) {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP 連線不可用（${method}）`));
    }
    return new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => {
        pending.delete(n);
        reject(new Error(`CDP 指令逾時（${timeoutMs}ms）：${method}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(n, { resolve, reject, timer });
      const payload = sessionId ? { id: n, method, params, sessionId } : { id: n, method, params };
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        pending.delete(n);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  function waitForEvent(method, sessionId = undefined, timeoutMs = LOAD_TIMEOUT_MS) {
    if (closed) return Promise.resolve({ timedOut: true });
    const key = `${sessionId || ''}:${method}`;
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        const set = listeners.get(key);
        if (set) {
          set.delete(handler);
          if (!set.size) listeners.delete(key);
        }
      };
      const handler = (params, err) => {
        if (done) return;
        done = true;
        cleanup();
        if (err) reject(err);
        else resolve({ timedOut: false, params });
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      let set = listeners.get(key);
      if (!set) { set = new Set(); listeners.set(key, set); }
      set.add(handler);
    });
  }

  return { send, waitForEvent, failAll };
}

/** 啟動單一獨立設定檔的 headless Chrome，直接從 stderr 取得 browser WS 位址。 */
async function launchBrowser(chrome, { timeoutMs = LAUNCH_TIMEOUT_MS } = {}) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'kage-chrome-'));
  const proc = spawn(chrome, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    // 允許讀取同目錄的字型與顆粒圖
    '--allow-file-access-from-files',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const entry = { proc, userDataDir };
  activeBrowsers.add(entry);
  ensureSignalHandlers();

  let ws = null;
  let cdpClient = null;
  let closing = null;
  let initialClaimed = false;

  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        const exited = new Promise(resolve => proc.once('exit', resolve));
        // 先透過 CDP Browser.close 讓瀏覽器有序關閉網路／快取子進程，避免退出後殘留快取檔。
        if (cdpClient) {
          cdpClient.send('Browser.close', {}, undefined, 1500).catch(() => {});
        } else {
          try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        }
        const termTimer = setTimeout(() => {
          try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        }, 800);
        const killTimer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }, 2500);
        termTimer.unref?.();
        killTimer.unref?.();
        await Promise.race([exited, sleep(3500)]);
        clearTimeout(termTimer);
        clearTimeout(killTimer);
      }
      try { ws?.close(); } catch { /* ignore */ }
      try {
        rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        activeBrowsers.delete(entry);
      } catch { /* retry on process exit */ }
      maybeRemoveSignalHandlers();
    })();
    return closing;
  };

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.off('error', onError);
        proc.off('exit', onExit);
        // 持續排空 stderr，避免大量瀏覽器日誌塞滿管道阻塞進程
        proc.stderr?.resume();
        if (err) reject(err);
        else resolve(val);
      };
      const onData = chunk => {
        buf += chunk.toString('utf8');
        if (buf.length > 8192) buf = buf.slice(-4096);
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) finish(null, m[1]);
      };
      const onError = err => finish(new Error(`無法啟動 Chrome：${err.message}`));
      const onExit = (code, sig) => finish(new Error(`Chrome 過早結束（code=${code}, sig=${sig}）`));
      const timer = setTimeout(() => finish(new Error('等不到 Chrome 的偵錯埠')), timeoutMs);
      timer.unref?.();
      proc.stderr?.on('data', onData);
      proc.once('error', onError);
      proc.once('exit', onExit);
    });

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 連線逾時')), timeoutMs);
      timer.unref?.();
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket 連線失敗')); }, { once: true });
    });

    const cdp = createCDPClient(ws, DEFAULT_CMD_TIMEOUT_MS);
    cdpClient = cdp;
    proc.once('exit', () => cdp.failAll(new Error('Chrome 進程已終止')));

    async function openTab({ reuseInitial = false } = {}) {
      let targetId = null;
      if (reuseInitial && !initialClaimed) {
        initialClaimed = true;
        try {
          const { targetInfos } = await cdp.send('Target.getTargets');
          const page = targetInfos?.find(t => t.type === 'page');
          if (page) targetId = page.targetId;
        } catch { /* fallback to createTarget */ }
      }
      if (!targetId) {
        // --headless=new 下同進程多分頁必須各自開新視窗，否則背景分頁的 rAF 會被節流停擺。
        const res = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
        targetId = res.targetId;
      }
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const tab = {
        targetId,
        sessionId,
        currentUrl: null,
        currentBgOnly: false,
        mutated: false,
        send: (method, params = {}, cmdTimeoutMs) => cdp.send(method, params, sessionId, cmdTimeoutMs),
        waitForEvent: (method, evTimeoutMs) => cdp.waitForEvent(method, sessionId, evTimeoutMs),
      };
      await Promise.all([tab.send('Page.enable'), tab.send('Runtime.enable')]);
      return tab;
    }

    return { openTab, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/** 彈性 Chrome 瀏覽器池：依工作量按需擴展，每個 Chrome 最多開 2 個獨立視窗分頁。 */
export function createBrowserPool(chrome, { maxBrowsers = 4, tabsPerBrowser = 2 } = {}) {
  const browserPromises = [];
  const tabPromises = new Map();
  let closed = false;

  function ensureBrowser(index) {
    if (closed) return Promise.reject(new Error('瀏覽器池已關閉'));
    if (index >= maxBrowsers) return Promise.reject(new Error(`超過瀏覽器池上限：${maxBrowsers}`));
    if (!browserPromises[index]) {
      browserPromises[index] = launchBrowser(chrome);
    }
    return browserPromises[index];
  }

  function ensureTab(browserIndex, tabIndex) {
    if (tabIndex >= tabsPerBrowser) {
      return Promise.reject(new Error(`超過單一瀏覽器分頁上限：${tabsPerBrowser}`));
    }
    const key = `${browserIndex}:${tabIndex}`;
    if (!tabPromises.has(key)) {
      const p = ensureBrowser(browserIndex).then(b => b.openTab({ reuseInitial: tabIndex === 0 }));
      tabPromises.set(key, p);
    }
    return tabPromises.get(key);
  }

  async function ensureWorkers(numWorkers) {
    const count = Math.max(1, Math.min(numWorkers, maxBrowsers * tabsPerBrowser));
    const promises = [];
    for (let k = 0; k < count; k++) {
      promises.push(ensureTab(Math.floor(k / tabsPerBrowser), k % tabsPerBrowser));
    }
    return Promise.all(promises);
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (shuttingDown) {
      await shuttingDown;
      return;
    }
    const launched = await Promise.allSettled(browserPromises.filter(Boolean));
    await Promise.all(launched.map(r => (r.status === 'fulfilled' ? r.value.close() : null)));
  }

  return { ensureBrowser, ensureTab, ensureWorkers, close, maxBrowsers, tabsPerBrowser };
}

async function waitRaf(tab, frames = 2) {
  const expr = frames <= 1
    ? 'new Promise(r => requestAnimationFrame(() => r()))'
    : 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))';
  await tab.send('Runtime.evaluate', { expression: expr, awaitPromise: true });
}

async function injectStyle(tab, id, css) {
  await tab.send('Runtime.evaluate', {
    expression: `(() => {
      if (document.getElementById(${JSON.stringify(id)})) return;
      const s = document.createElement('style');
      s.id = ${JSON.stringify(id)};
      s.textContent = ${JSON.stringify(css)};
      (document.head || document.documentElement).appendChild(s);
    })()`,
  });
}

async function loadAndSettle(tab, fileUrl, { width, height, bgOnly = false, loadTimeoutMs = LOAD_TIMEOUT_MS }) {
  tab.currentUrl = null;
  tab.mutated = true;
  await tab.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: width < 768,
  });

  const loadPromise = tab.waitForEvent('Page.loadEventFired', loadTimeoutMs);
  const nav = await tab.send('Page.navigate', { url: fileUrl });
  if (nav?.errorText) throw new Error(`頁面導覽失敗：${nav.errorText}（${fileUrl}）`);
  const { timedOut: loadTimedOut } = await loadPromise;
  if (loadTimedOut) {
    // 外部資源逾時卡死時停止載入，避免後續字型/圖片/截圖持續被阻塞。
    await tab.send('Page.stopLoading').catch(() => {});
  }

  if (bgOnly) {
    await injectStyle(tab, '__kage_bgonly', BG_ONLY_CSS);
  }

  const imgTimeout = loadTimedOut ? 500 : 2000;
  const fontTimeout = loadTimedOut ? 500 : 3000;
  await tab.send('Runtime.evaluate', {
    expression: `(async () => {
      const withTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
      if (document.fonts && document.fonts.ready) {
        await withTimeout(document.fonts.ready, ${fontTimeout});
      }
      const imgs = Array.from(document.images || []);
      const pending = imgs.filter(img => !img.complete);
      if (pending.length) {
        await withTimeout(Promise.all(pending.map(img => new Promise(res => {
          img.addEventListener('load', res, { once: true });
          img.addEventListener('error', res, { once: true });
        }))), ${imgTimeout});
      }
      await withTimeout(Promise.all(imgs.map(img =>
        img.complete && img.naturalWidth > 0 && img.decode ? img.decode().catch(() => {}) : Promise.resolve()
      )), ${imgTimeout});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`,
    awaitPromise: true,
  });

  tab.currentUrl = fileUrl;
  tab.currentBgOnly = bgOnly;
  tab.mutated = false;
}

const PROBE_FRAMES_EXPR = `(() => {
  if (!document.getElementById('__kage_notrans')) {
    const s = document.createElement('style');
    s.id = '__kage_notrans';
    s.textContent = ${JSON.stringify(NO_TRANSITION_CSS)};
    (document.head || document.documentElement).appendChild(s);
  }
  for (const el of document.querySelectorAll('*')) {
    const t = getComputedStyle(el).scrollSnapType || '';
    if (/^x[\\s]|^x$/.test(t) && el.scrollWidth > el.clientWidth + 1) {
      window.__kageDeck = el;
      // 捲動動畫會讓截圖拍到中間幀，量測期間關掉。
      el.style.scrollBehavior = 'auto';
      return { horizontal: true, n: Math.round(el.scrollWidth / el.clientWidth) };
    }
  }
  return { horizontal: false };
})()`;

/** 在單一分頁截一張圖（同網址且未變動時直接改視窗大小，免重新載入）。 */
export async function captureSingleOnTab(tab, fileUrl, { width, height, out, fullPage = false, bgOnly = false }) {
  const canReuse =
    !fullPage &&
    !tab.mutated &&
    tab.currentUrl === fileUrl &&
    tab.currentBgOnly === bgOnly;

  if (canReuse) {
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width < 768,
    });
    // 從桌面寬度動態切換到 mobile 時，若頁面有水平溢出 Blink 會自動縮小
    // visualViewport.scale 以塞進視窗；設回 1 與初始載入的 initial-scale=1 一致。
    await tab.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await waitRaf(tab, 2);
  } else {
    await loadAndSettle(tab, fileUrl, { width, height, bgOnly });
  }

  // 整頁截圖不能用 captureBeyondViewport：背景材質掛在 position: fixed 的
  // .bg-fixed 上，那種擷取方式只讓 fixed 元素覆蓋一個視窗高度，底下會是
  // 純黑 —— 漏光與顆粒都斷掉，內容還在。實測 3906px 高的長文，底部 luma
  // 只有 1.0 而頂部是 23.1。
  //
  // 改成兩段：先量內容高度，再把視窗本身設成那個高度，fixed 自然覆蓋全頁。
  if (fullPage) {
    tab.mutated = true;
    const { cssContentSize } = await tab.send('Page.getLayoutMetrics');
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width, height: Math.ceil(cssContentSize.height), deviceScaleFactor: 1, mobile: width < 768,
    });
    await waitRaf(tab, 2);
  }

  const { data } = await tab.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
  await writeFile(out, Buffer.from(data, 'base64'));
  return out;
}

/**
 * 逐框輸出。設計語言的參考框是「單一可視框」而非文件總長度 —— 一道漏光
 * 拉伸成 3900px 不是任何讀者看得到的構圖，中央沉暗只在一個框內成立。
 * 框數達 8 框以上時自動擴充瀏覽器池並行擷取。
 */
export async function captureFramesOnPool(pool, fileUrl, { width, height, out, bgOnly = false }) {
  const tab0 = await pool.ensureTab(0, 0);
  await loadAndSettle(tab0, fileUrl, { width, height, bgOnly });
  tab0.mutated = true;

  const { result } = await tab0.send('Runtime.evaluate', {
    expression: PROBE_FRAMES_EXPR,
    returnByValue: true,
  });
  const deck = result?.value ?? { horizontal: false };
  const { cssContentSize } = await tab0.send('Page.getLayoutMetrics');
  const n = deck.horizontal
    ? Math.max(1, deck.n)
    : Math.max(1, Math.ceil(cssContentSize.height / height));

  const outs = new Array(n);
  const framePath = i => out.replace(/\.png$/, `-f${String(i + 1).padStart(2, '0')}.png`);

  const captureFrame = async (tab, i) => {
    const expr = deck.horizontal
      ? `(async () => {
          window.__kageDeck.scrollLeft = ${i} * window.__kageDeck.clientWidth;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`
      : `(async () => {
          window.scrollTo(0, ${i * height});
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`;
    await tab.send('Runtime.evaluate', { expression: expr, awaitPromise: true });
    const { data } = await tab.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
    const p = framePath(i);
    await writeFile(p, Buffer.from(data, 'base64'));
    outs[i] = p;
  };

  if (n < 8) {
    for (let i = 0; i < n; i++) await captureFrame(tab0, i);
    return outs;
  }

  const targetBrowsers = Math.min(pool.maxBrowsers, Math.ceil(n / 4));
  const targetWorkers = Math.min(n, targetBrowsers * pool.tabsPerBrowser);

  let nextIdx = 0;
  let firstErr = null;

  const runLoop = async tab => {
    while (!firstErr) {
      const i = nextIdx++;
      if (i >= n) break;
      try {
        await captureFrame(tab, i);
      } catch (err) {
        if (!firstErr) firstErr = err;
        break;
      }
    }
  };

  // Worker 0 立刻用已載入好的 tab0 開始截圖；其餘 worker 並行啟動與載入後加入佇列。
  const workers = [runLoop(tab0)];
  for (let k = 1; k < targetWorkers; k++) {
    const bIdx = Math.floor(k / pool.tabsPerBrowser);
    const tIdx = k % pool.tabsPerBrowser;
    workers.push((async () => {
      try {
        const tab = await pool.ensureTab(bIdx, tIdx);
        if (firstErr || nextIdx >= n) return;
        await loadAndSettle(tab, fileUrl, { width, height, bgOnly });
        tab.mutated = true;
        await tab.send('Runtime.evaluate', { expression: PROBE_FRAMES_EXPR, returnByValue: true });
        await runLoop(tab);
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    })());
  }

  await Promise.all(workers);
  if (firstErr) throw firstErr;
  return outs;
}

/**
 * 用 CDP 截圖並寫檔。
 * @param {string} chrome 執行檔路徑
 * @param {string} fileUrl file:// 網址
 * @param {{width:number,height:number,out:string,fullPage?:boolean,frames?:boolean,settleMs?:number,bgOnly?:boolean}} o
 */
export async function captureCDP(chrome, fileUrl, { width, height, out, fullPage = false, frames = false, settleMs = 400, bgOnly = false }) {
  void settleMs;
  const pool = createBrowserPool(chrome);
  try {
    if (frames) {
      return await captureFramesOnPool(pool, fileUrl, { width, height, out, bgOnly });
    }
    const tab = await pool.ensureTab(0, 0);
    return await captureSingleOnTab(tab, fileUrl, { width, height, out, fullPage, bgOnly });
  } finally {
    await pool.close();
  }
}
