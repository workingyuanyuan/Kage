// 用系統上的 headless Chrome 把 HTML 檔渲染成 PNG。
//
// SKILL.md 把「1280 與 375 兩個寬度看過畫面」列為硬性步驟，`kage bg` 也需要
// PNG 才能量 —— 但倉庫本來沒有任何 HTML→PNG 的路徑，那條規則等於沒有工具支撐。
//
// 刻意不引入 puppeteer／playwright：那會為了截圖背上一個上百 MB 的瀏覽器下載，
// 而任何開發或 CI 環境幾乎都已經有 Chrome 或 Edge。找不到就明說找不到。
import { existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join, basename, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  captureCDP,
  createBrowserPool,
  captureSingleOnTab,
  captureFramesOnPool,
} from './cdp.mjs';

const CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
];

export function findBrowser() {
  if (process.env.KAGE_CHROME && existsSync(process.env.KAGE_CHROME)) return process.env.KAGE_CHROME;
  return CANDIDATES.find(existsSync) || null;
}

function prepareJob(htmlPath, { width = 1280, height = 800, out, full = false, frames = false, bgOnly = false } = {}) {
  const abs = resolve(htmlPath);
  if (!existsSync(abs)) throw new Error(`檔案不存在：${abs}`);
  const target = out ?? join(dirname(abs),
    `${basename(abs, extname(abs))}${bgOnly ? '-bg' : ''}-${width}.png`);
  mkdirSync(dirname(resolve(target)), { recursive: true });
  return {
    fileUrl: pathToFileURL(abs).href,
    width,
    height,
    out: target,
    fullPage: full,
    frames,
    bgOnly,
  };
}

/**
 * 截一張圖。回傳輸出路徑。
 *
 * 一定要用檔案原本的位置開 file://：字型與顆粒圖都是相對路徑引用，
 * 把 HTML 複製到別處會讓兩者靜默失效 —— 而字型退回無襯線是看得出來卻
 * 不會報錯的那種壞法。
 */
export async function shoot(htmlPath, opts = {}) {
  const chrome = findBrowser();
  if (!chrome) throw new Error(
    '找不到 Chrome 或 Edge。設 KAGE_CHROME 指向執行檔，或改用你自己的瀏覽器工具截圖。');

  const job = prepareJob(htmlPath, opts);
  // CDP 路徑：版面視窗由 Emulation 指定，才拿得到真正的 375px；
  // --bg-only 改由 CDP 直接注入樣式，不再於來源目錄旁建立暫存檔。
  return await captureCDP(chrome, job.fileUrl, job);
}

/**
 * 批次截圖，共用瀏覽器池並在多檔案或多框時自動並行。
 * 回傳與輸入順序一致的 `{ ok, result?, error? }` 陣列。
 */
export async function shootBatch(jobs) {
  const chrome = findBrowser();
  if (!chrome) throw new Error(
    '找不到 Chrome 或 Edge。設 KAGE_CHROME 指向執行檔，或改用你自己的瀏覽器工具截圖。');

  const results = new Array(jobs.length);
  const singleGroups = new Map();
  const frameJobs = [];

  for (let i = 0; i < jobs.length; i++) {
    const raw = jobs[i];
    try {
      const prepared = prepareJob(raw.htmlPath, raw);
      if (prepared.frames) {
        frameJobs.push({ index: i, job: prepared });
      } else {
        const key = `${prepared.fileUrl}\0${prepared.bgOnly ? 1 : 0}\0${prepared.fullPage ? 1 : 0}`;
        let group = singleGroups.get(key);
        if (!group) { group = []; singleGroups.set(key, group); }
        group.push({ index: i, job: prepared });
      }
    } catch (error) {
      results[i] = { ok: false, error };
    }
  }

  const groups = [...singleGroups.values()];
  if (!groups.length && !frameJobs.length) return results;

  const pool = createBrowserPool(chrome);
  try {
    if (groups.length) {
      const singleCount = groups.reduce((acc, g) => acc + g.length, 0);
      const numWorkers = singleCount <= 2 && groups.length === 1
        ? 1
        : Math.min(pool.maxBrowsers * pool.tabsPerBrowser, groups.length);
      const tabs = await pool.ensureWorkers(numWorkers);

      let nextGroup = 0;
      const runWorker = async tab => {
        while (true) {
          const g = groups[nextGroup++];
          if (!g) break;
          for (const { index, job } of g) {
            try {
              const result = await captureSingleOnTab(tab, job.fileUrl, job);
              results[index] = { ok: true, result };
            } catch (error) {
              results[index] = { ok: false, error };
            }
          }
        }
      };

      await Promise.all(tabs.map(runWorker));
    }

    for (const { index, job } of frameJobs) {
      try {
        const result = await captureFramesOnPool(pool, job.fileUrl, job);
        results[index] = { ok: true, result };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  } finally {
    await pool.close();
  }

  return results;
}
