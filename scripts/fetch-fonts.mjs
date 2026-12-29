// Fetch Google's frequency-split Noto Serif TC woff2 subsets and self-host them.
// Rewrites the @font-face src URLs to relative paths.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const OUT = process.argv[2];
const CSS = process.argv[3];

const css = await readFile(CSS, 'utf8');
await mkdir(join(OUT, 'files'), { recursive: true });

const faceRe = /@font-face\s*\{[\s\S]*?\}/g;
const faces = css.match(faceRe) ?? [];
console.log(`faces: ${faces.length}`);

const jobs = [];
const byKey = new Map();
for (const face of faces) {
  const wm = /font-weight:\s*(\d+)(?:\s+(\d+))?/.exec(face);
  const url = /url\((https:\/\/[^)]+\.woff2)\)/.exec(face)?.[1];
  if (!wm || !url) continue;
  const wMin = Number(wm[1]);
  const wMax = Number(wm[2] ?? wm[1]);
  const family = /font-family:\s*([^;]+);/.exec(face)?.[1]?.trim() ?? '';
  const style = /font-style:\s*([^;]+);/.exec(face)?.[1]?.trim() ?? '';
  const display = /font-display:\s*([^;]+);/.exec(face)?.[1]?.trim() ?? '';
  const range = /unicode-range:\s*([^;]+);/.exec(face)?.[1]?.trim() ?? '';
  const key = `${url}\0${family}\0${style}\0${display}\0${range}`;

  const existing = byKey.get(key);
  if (existing) {
    existing.minWeight = Math.min(existing.minWeight, wMin);
    existing.maxWeight = Math.max(existing.maxWeight, wMax);
    continue;
  }

  // Most subsets carry a numeric index; the Latin/Cyrillic/Greek ones do not.
  const idx = /\.(\d+)\.woff2$/.exec(url)?.[1] ?? `x${/([A-Za-z0-9]{8})\.woff2$/.exec(url)[1]}`;
  const job = { face, url, idx, minWeight: wMin, maxWeight: wMax };
  byKey.set(key, job);
  jobs.push(job);
}
for (const j of jobs) {
  // Keep the lowest weight prefix so collapsed variable-font subsets retain stable names.
  j.name = `noto-serif-tc-${j.minWeight}-${j.idx}.woff2`;
}
console.log(`unique subsets: ${jobs.length}`);

let done = 0, bytes = 0;
const CONC = 12;
async function worker(queue) {
  while (queue.length) {
    const j = queue.shift();
    const res = await fetch(j.url, { headers: { 'User-Agent': 'Mozilla/5.0 Chrome/120' } });
    if (!res.ok) throw new Error(`${res.status} ${j.url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    await writeFile(join(OUT, 'files', j.name), buf);
    bytes += buf.length; done++;
    if (done % 40 === 0) console.log(`  ${done}/${jobs.length}`);
  }
}
const queue = [...jobs];
await Promise.all(Array.from({ length: CONC }, () => worker(queue)));

let out = `/* Noto Serif TC — self-hosted, frequency-split subsets.
   Source: Google Fonts (fonts.gstatic.com), SIL Open Font License 1.1.
   ${jobs.length} subset files; the browser downloads only the ranges a page
   actually uses. Do not hand-edit — regenerate with scripts/fetch-fonts.mjs. */\n\n`;
for (const j of jobs) {
  const weight = j.minWeight === j.maxWeight ? `${j.minWeight}` : `${j.minWeight} ${j.maxWeight}`;
  out += j.face
    .replace(/font-weight:\s*\d+(?:\s+\d+)?/, `font-weight: ${weight}`)
    .replace(/url\(https:\/\/[^)]+\.woff2\)/, `url(./files/${j.name})`) + '\n';
}
await writeFile(join(OUT, 'noto-serif-tc.css'), out, 'utf8');

console.log(`\ndone: ${done} files, ${(bytes / 1048576).toFixed(2)} MB`);
