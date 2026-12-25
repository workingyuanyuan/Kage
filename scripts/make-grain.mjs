// 產生全域顆粒層的噪點圖：200x200、8-bit 灰階、mean 128、SD 約 74。
//
// 這張圖是設計語言的核心材質，規格不可任意更動：
//   - 以 opacity 0.10、normal 混合疊在 #000 上，合成結果必須是 luma ≈ 12.8（#0D0D0D）
//     且高通殘差 SD 落在 6–14（目標 8）。mean 與 SD 兩者要同時達標，
//     只有近似均勻分布的噪點做得到 —— feTurbulence 的分布太窄（SD ≈ 20），
//     拉寬就會把 mean 一起推高，數學上無解。
//   - 量化到 32 階可讓 PNG 從 64 KB 壓到 40 KB，而 SD 不受影響。
//   - 使用固定種子，重跑產生位元相同的檔案。
//
// 用法：node scripts/make-grain.mjs [輸出路徑]
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { encodeGray8 } from './lib/png.mjs';

const SIZE = 200;
const QUANT_STEP = 32;      // 32 階量化，見上方註解
const SEED = 0x31393939;    // "1999"

// mulberry32：小、快、可重現
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = rng(SEED);

// 灰階每像素 1 byte
const raw = Buffer.alloc(SIZE * SIZE);
let p = 0;
let sum = 0, sum2 = 0;
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const v = Math.min(255, Math.round(Math.floor(rand() * 256) / QUANT_STEP) * QUANT_STEP);
    raw[p++] = v;
    sum += v; sum2 += v * v;
  }
}
const n = SIZE * SIZE;
const mean = sum / n;
const sd = Math.sqrt(sum2 / n - mean * mean);

const png = encodeGray8(SIZE, SIZE, raw);

const out = process.argv[2] ?? 'assets/img/grain-200.png';
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, png);

// 合成預測：normal 混合、opacity 0.10、底色 #000
const compositeMean = mean * 0.10;
const compositeSD = sd * 0.10;

console.log(`寫入 ${out}`);
console.log(`  尺寸        ${SIZE}x${SIZE}  ${(png.length / 1024).toFixed(1)} KB`);
console.log(`  源 mean/SD  ${mean.toFixed(2)} / ${sd.toFixed(2)}   （目標 128 / 74）`);
console.log(`  合成@0.10   luma ${compositeMean.toFixed(2)} · SD ${compositeSD.toFixed(2)}`);
console.log(`  驗收        mean ${compositeMean >= 8 && compositeMean <= 16 ? 'PASS' : 'FAIL'} (8–16)` +
            `  ·  SD ${compositeSD >= 6 && compositeSD <= 14 ? 'PASS' : 'FAIL'} (6–14)`);
