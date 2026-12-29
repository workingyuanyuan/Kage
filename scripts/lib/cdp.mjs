// 透過 DevTools Protocol 截圖。Node 內建 WebSocket，不需要任何依賴。
//
// 為什麼不用 `chrome --screenshot`：Windows 上的瀏覽器視窗有最小寬度，
// `--window-size=375,812` 實際拿到的版面視窗是 512px，然後把 512 寬的畫面
// 裁切成 375 寬的 PNG。看起來就像整頁水平溢出 —— 但頁面是好的，說謊的是工具。
// 實測：探針頁在 --window-size=375 下自報 clientWidth=512。
//
// Emulation.setDeviceMetricsOverride 設的是版面視窗，不受視窗最小尺寸限制。
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function debuggingPort(profile, signal) {
  for (let i = 0; i < 150; i++) {
    signal.throwIfAborted();
    try {
      const port = parseInt(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8'), 10);
      if (port) return port;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    await sleep(100);
  }
  throw new Error('等不到 Chrome 的偵錯埠');
}

// 同一批截圖共用 Chrome，每個尺寸另開分頁，避免繼承捲動位置與頁面狀態。
export async function withBrowser(chrome, run) {
  const dir = mkdtempSync(join(tmpdir(), 'kage-'));
  const profile = join(dir, 'profile');
  const group = process.platform !== 'win32';
  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = name => {
    const error = new Error(name);
    error.exitCode = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }[name];
    controller.abort(error);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) process.on(name, interrupt);
  let proc, closed;
  function stopTree() {
    if (!proc?.pid) return;
    if (group) {
      try { process.kill(-proc.pid, 'SIGKILL'); }
      catch (e) { if (e.code !== 'ESRCH') console.warn(e.message); }
    } else if (proc.exitCode === null && proc.signalCode === null) {
      spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { timeout: 5000, stdio: 'ignore' });
    }
  }
  function cleanup() {
    stopTree();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  process.once('exit', cleanup);
  try {
    proc = spawn(chrome, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars',
      '--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], {
      stdio: 'ignore', detached: group,
      env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir }
    });
    proc.once('error', e => controller.abort(e));
    closed = new Promise(resolve => proc.once('close', (code, sig) => {
      controller.abort(new Error(`Chrome 已結束（${sig ?? code}）`));
      resolve();
    }));
    const port = await debuggingPort(profile, signal);
    const result = await run((url, opts) => captureTab(port, signal, url, opts), signal);
    signal.throwIfAborted();
    return result;
  } finally {
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
      if (!group) stopTree();
      proc.kill();
      const timer = setTimeout(() => proc.kill('SIGKILL'), 2000);
      await closed;
      clearTimeout(timer);
    }
    for (const name of signals) process.off(name, interrupt);
    process.off('exit', cleanup);
    cleanup();
  }
}

export function captureCDP(chrome, fileUrl, options) {
  return withBrowser(chrome, capture => capture(fileUrl, options));
}

// 串行指令一次只有一個等待者。也可先掛上 load 事件，再送導覽指令。
function waitFor(ws, signal, label, matches) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const timer = setTimeout(() => finish(new Error(`CDP 逾時：${label}`)), 30000);
    function finish(error, value) {
      clearTimeout(timer);
      listeners.abort();
      error ? reject(error) : resolve(value);
    }
    const disconnected = () => finish(new Error(`CDP 連線中斷：${label}`));
    ws.addEventListener('close', disconnected, options);
    ws.addEventListener('error', disconnected, options);
    signal.addEventListener('abort', () => finish(signal.reason), options);
    if (signal.aborted) return finish(signal.reason);
    if (label === 'open') return ws.addEventListener('open', () => finish(), options);
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (matches(msg)) finish(msg.error && new Error(`${label}：${msg.error.message}`), msg.result);
    }, options);
  });
}

async function captureTab(port, signal, fileUrl, { width, height, out, fullPage = false, frames = false, settleMs = 400, css }) {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
    method: 'PUT', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw new Error(`Chrome 開啟分頁失敗：${response.status}`);
  const target = await response.json();
  let ws;
  let id = 0;
  function send(method, params = {}) {
    signal.throwIfAborted();
    if (ws.readyState !== WebSocket.OPEN) throw new Error('CDP 連線已關閉');
    const n = ++id;
    ws.send(JSON.stringify({ id: n, method, params }));
    return waitFor(ws, signal, method, msg => msg.id === n);
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  async function settle(ms = 0) {
    const broken = await evaluate(`(${ready})(${Number(ms)})`);
    for (const url of broken) console.warn(`圖片解碼失敗，截圖保留缺圖狀態：${url.slice(0, 180)}`);
  }
  try {
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await waitFor(ws, signal, 'open');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: width < 768 });
    if (css) {
      // 在首次繪製前注入樣式，不必在原檔旁寫暫存 HTML。
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `
        if (window === top) new MutationObserver((_, observer) => {
          if (!document.head) return;
          observer.disconnect();
          const style = document.createElement('style');
          style.textContent = ${JSON.stringify(css)};
          document.head.append(style);
        }).observe(document, { childList: true, subtree: true });
      ` });
    }
    // 快取導覽回覆前已送達的 load，排除 about:blank 和子框架的事件。
    await send('Page.setLifecycleEventsEnabled', { enabled: true });
    const loaded = new Set();
    const remember = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Page.lifecycleEvent' && msg.params.name === 'load') loaded.add(msg.params.loaderId);
    };
    ws.addEventListener('message', remember);
    const { loaderId, errorText } = await send('Page.navigate', { url: fileUrl });
    ws.removeEventListener('message', remember);
    if (errorText || !loaderId) throw new Error(`${fileUrl}：${errorText || '沒有載入文件'}`);
    if (!loaded.has(loaderId)) {
      await waitFor(ws, signal, 'load', msg => msg.method === 'Page.lifecycleEvent' &&
        msg.params.loaderId === loaderId && msg.params.name === 'load');
    }
    await settle(settleMs);

    // 整頁截圖不能用 captureBeyondViewport：背景材質掛在 position: fixed 的
    // .bg-fixed 上，那種擷取方式只讓 fixed 元素覆蓋一個視窗高度，底下會是
    // 純黑 —— 漏光與顆粒都斷掉，內容還在。實測 3906px 高的長文，底部 luma
    // 只有 1.0 而頂部是 23.1。
    //
    // 改成兩段：先量內容高度，再把視窗本身設成那個高度，fixed 自然覆蓋全頁。
    // 代價是漏光的垂直半徑是視窗高度的百分比，視窗拉高後漸層也跟著拉高 ——
    // 那是 CSS 對該尺寸視窗的正確渲染，但與使用者在一般視窗看到的構圖不同。
    if (fullPage) {
      const { cssContentSize } = await send('Page.getLayoutMetrics');
      await send('Emulation.setDeviceMetricsOverride', {
        width, height: Math.ceil(cssContentSize.height), deviceScaleFactor: 1, mobile: width < 768,
      });
      await settle();
    }

    // 逐框輸出。設計語言的參考框是「單一可視框」而非文件總長度 —— 一道漏光
    // 拉伸成 3900px 不是任何讀者看得到的構圖，中央沉暗只在一個框內成立。
    // 所以長文件的正確影像是 N 個等高的框，每一框都帶正確的背景。
    //
    // 「一框」由文件自己的分頁方向決定，不是永遠垂直。slides 的 .deck 是
    // `scroll-snap-type: x mandatory` 的水平捲動容器：文件高度剛好一個視窗，
    // 垂直切框永遠只出 f01，第 2 頁之後不可達。所以先問頁面往哪個方向分頁，
    // 再照那個方向走 —— 這是讓既有旗標對所有模板都成立，不是新增模式。
    if (frames) {
      const probe = `(() => {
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
      const deck = await evaluate(probe);

      const { cssContentSize } = await send('Page.getLayoutMetrics');
      const n = deck.horizontal
        ? Math.max(1, deck.n)
        : Math.max(1, Math.ceil(cssContentSize.height / height));
      const outs = [];
      for (let i = 0; i < n; i++) {
        await evaluate(deck.horizontal
          ? `window.__kageDeck.scrollTo({ left: ${i} * window.__kageDeck.clientWidth, behavior: 'instant' })`
          : `window.scrollTo({ top: ${i * height}, behavior: 'instant' })`);
        await settle();
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        const p = out.replace(/\.png$/, `-f${String(i + 1).padStart(2, '0')}.png`);
        writeFileSync(p, Buffer.from(data, 'base64'));
        outs.push(p);
      }
      return outs;
    }

    const { data } = await send('Page.captureScreenshot', { format: 'png' });

    writeFileSync(out, Buffer.from(data, 'base64'));
    return out;
  } finally {
    try {
      if (!signal.aborted) {
        const closed = await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
        });
        if (!closed.ok && closed.status !== 404) throw new Error('Chrome 關閉分頁失敗');
        await closed.text();
      }
    } catch (err) {
      if (!signal.aborted) console.warn('Chrome 關閉分頁失敗：' + err.message);
    } finally { ws?.close(); }
  }
}

// 在頁面中執行。捲動或改尺寸後先讓觀察器觸發，再等入場動畫與資源。
async function ready(ms) {
  const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
  await paint();
  await document.fonts.ready;
  function visible(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  }
  const images = [...document.images].filter(img => (img.currentSrc || img.src) && visible(img));
  const broken = [];
  await Promise.all(images.map(img => img.decode().catch(() => broken.push(img.currentSrc || img.src))));
  await paint();
  const animations = document.getAnimations().filter(a =>
    a.playState === 'running' && a.playbackRate && a.timeline === document.timeline &&
    Number.isFinite(a.effect?.getComputedTiming().endTime) && a.effect.target && visible(a.effect.target));
  // 超長的有限動畫直接取終點，避免讓整張截圖在 CDP 逾時。
  for (const a of animations) {
    const remaining = a.playbackRate < 0 ? a.currentTime : a.effect.getComputedTiming().endTime - a.currentTime;
    if (remaining / Math.abs(a.playbackRate) > 5000) a.finish();
  }
  let timer;
  try {
    await Promise.race([
      Promise.allSettled(animations.map(a => a.finished)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('動畫等待逾時')), 6000); })
    ]);
  } finally { clearTimeout(timer); }
  await paint();
  return broken;
}
