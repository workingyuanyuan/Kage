// Fetch Google's frequency-split Noto Serif TC woff2 subsets and self-host them.
// Rewrites the @font-face src URLs to relative paths.
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';

const OUT = process.argv[2];
const CSS = process.argv[3];

const css = await readFile(CSS, 'utf8');
await mkdir(join(OUT, 'files'), { recursive: true });

async function atomicWrite(path, data) {
  const temp = path + '.tmp-' + randomUUID();
  try {
    await writeFile(temp, data);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function valid(buf) {
  return buf.length >= 48 && buf.toString('latin1', 0, 4) === 'wOF2' && buf.readUInt32BE(8) === buf.length;
}

async function download(url) {
  for (let attempt = 0; ; attempt++) {
    let retry = true;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 Chrome/120' }, signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) {
        retry = res.status === 408 || res.status === 429 || res.status >= 500;
        await res.body?.cancel();
        throw new Error(`${res.status} ${url}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!valid(buf)) throw new Error(`Invalid WOFF2: ${url}`);
      return buf;
    } catch (err) {
      if (!retry || attempt >= 2) throw err;
      await sleep(250 * 2 ** attempt);
    }
  }
}

// A stable subset filename can point at different bytes after a Google Fonts update.
const cachePath = join(OUT, '.fetch-fonts.json');
const digest = (url, buf) => createHash('sha256').update(url).update('\0').update(buf).digest('hex');
const readOptional = path => readFile(path).catch(err => {
  if (err.code !== 'ENOENT') throw err;
});
const raw = process.argv.includes('--force') ? null : await readOptional(cachePath);
let previous = {};
try { previous = JSON.parse(raw ?? '{}') ?? {}; }
catch { console.warn('Ignoring invalid font cache metadata'); }
const cache = {};
let skipped = 0;

const faceRe = /@font-face\s*\{[\s\S]*?\}/g;
const faces = css.match(faceRe) ?? [];
console.log(`faces: ${faces.length}`);

// Share the binary, keeping each CSS face intact. A continuous 400..600
// declaration would change how the browser renders intermediate weights.
const jobs = [];
const byUrl = new Map();
const rules = [];
for (const face of faces) {
  const weight = /font-weight:\s*(\d+)/.exec(face)?.[1];
  const url = /url\((https:\/\/[^)]+\.woff2)\)/.exec(face)?.[1];
  if (!weight || !url) continue;
  // Most subsets carry a numeric index; the Latin/Cyrillic/Greek ones do not.
  const idx = /\.(\d+)\.woff2$/.exec(url)?.[1] ?? `x${/([A-Za-z0-9]{8})\.woff2$/.exec(url)[1]}`;
  const name = `noto-serif-tc-${weight}-${idx}.woff2`;
  if (!byUrl.has(url)) {
    byUrl.set(url, name);
    jobs.push({ url, name });
  }
  rules.push({ face, name: byUrl.get(url) });
}

if (!jobs.length) throw new Error('No WOFF2 subsets in input CSS');
if (new Set(jobs.map(j => j.name)).size !== jobs.length) throw new Error('Duplicate subset filename');

let done = 0, bytes = 0;
const CONC = 12;
async function worker(queue) {
  while (queue.length) {
    const j = queue.shift();
    const path = join(OUT, 'files', j.name);
    let buf = previous[j.name] && await readOptional(path);
    if (buf && valid(buf) && digest(j.url, buf) === previous[j.name]) {
      skipped++;
    } else {
      buf = await download(j.url);
      j.download = buf;
    }
    cache[j.name] = digest(j.url, buf);
    bytes += buf.length; done++;
    if (done % 40 === 0) console.log(`  ${done}/${jobs.length}`);
  }
}
const queue = [...jobs];
await Promise.all(Array.from({ length: CONC }, () => worker(queue).catch(err => {
  queue.length = 0;
  throw err;
})));
// Keep the previous font set intact on network failures. The full set is ~11 MiB.
for (const j of jobs) {
  if (j.download) await atomicWrite(join(OUT, 'files', j.name), j.download);
}

let out = `/* Noto Serif TC — self-hosted, frequency-split subsets.
   Source: Google Fonts (fonts.gstatic.com), SIL Open Font License 1.1.
   ${jobs.length} subset files; the browser downloads only the ranges a page
   actually uses. Do not hand-edit — regenerate with scripts/fetch-fonts.mjs. */\n\n`;
for (const j of rules) {
  out += j.face.replace(/url\(https:\/\/[^)]+\.woff2\)/, `url(./files/${j.name})`) + '\n';
}
await atomicWrite(cachePath, JSON.stringify(cache, Object.keys(cache).sort(), 2) + '\n');
await atomicWrite(join(OUT, 'noto-serif-tc.css'), out);

console.log(`\ndone: ${done} files (${skipped} cached), ${(bytes / 1048576).toFixed(2)} MB`);
