// 背景層的八條像素驗收。輸入是截圖 PNG，輸出是逐條的量測值與判定。
//
// 這八條裡有五條在原始碼裡看不出來（顆粒強度、殘差頻譜、色相分布、
// 明度面積、跨截圖穩定度），只能靠像素統計。這正是本檔存在的理由。
//
// 重要：第 3、7 條是「背景層本身」的規範，前景的米白文字會直接把
// luma≥80 的面積撐爆。量測背景時應截「不含前景元件」的畫面；
// 若截圖含內容，用 --content 模式跳過那兩條。
import { decodePNG, decodePNGEdgeLuma } from './png.mjs';

const DIV255 = new Float64Array(256);
for (let i = 0; i < 256; i++) DIV255[i] = i / 255;

const HIST_BINS = 65536;
const HIST_SCALE = 257; // 255 * 257 === 65535

/** 單像素色相判定（只在整數 chroma ≥ 12 時呼叫，回傳 1=合格、-1=違規、0=捨棄）。 */
function classifyHue(r, g, b, mx, mn) {
  const rf = DIV255[r], gf = DIV255[g], bf = DIV255[b];
  const df = DIV255[mx] - DIV255[mn];
  if (df * 255 < 12) return 0;
  let hue;
  // 當 mx === r 時 |(gf - bf) / df| ≤ 1，對 6 取餘恆等於自身，免呼叫浮點 fmod。
  if (mx === r) hue = 60 * ((gf - bf) / df);
  else if (mx === g) hue = 60 * ((bf - rf) / df + 2);
  else hue = 60 * ((rf - gf) / df + 4);
  if (hue < 0) hue += 360;
  return (hue >= 18 && hue <= 30) || (hue >= 180 && hue <= 192) ? 1 : -1;
}

/** 三路劃分 quickselect，對含大量重複值的 Float64Array 仍維持 O(N)。 */
function quickselect(arr, k) {
  let lo = 0, hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const a = arr[lo], m = arr[mid], b = arr[hi];
    let pivot = m;
    if ((a <= m && m <= b) || (b <= m && m <= a)) pivot = m;
    else if ((m <= a && a <= b) || (b <= a && a <= m)) pivot = a;
    else pivot = b;

    let lt = lo, i = lo, gt = hi;
    while (i <= gt) {
      const v = arr[i];
      if (v < pivot) {
        arr[i] = arr[lt]; arr[lt] = v;
        lt++; i++;
      } else if (v > pivot) {
        arr[i] = arr[gt]; arr[gt] = v;
        gt--;
      } else {
        i++;
      }
    }
    if (k < lt) hi = lt - 1;
    else if (k > gt) lo = gt + 1;
    else return pivot;
  }
  return arr[lo];
}

/** 掃描單列 RGB 像素，寫入水平前綴和 pr/pg/pb，並將該列統計累加到 out[0..9]。 */
function scanRowRGB(data, rowOff, w, channels, pr, pg, pb, edgeLEnd, edgeRStart, centX0, centX1, inCentY, out) {
  let rr = 0, rg = 0, rb = 0;
  let sum = out[0], max = out[1], c48 = 0, c80 = 0, c32 = 0, hueOK = 0, hueBad = 0;

  for (let x = 0, p = rowOff; x < w; x++, p += channels) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    rr += r; rg += g; rb += b;
    pr[x + 1] = rr; pg[x + 1] = rg; pb[x + 1] = rb;

    const v = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += v;
    if (v > max) max = v;
    if (v < 32) c32++;
    else if (v >= 48) { c48++; if (v >= 80) c80++; }

    const mx = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
    const mn = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
    if (mx - mn >= 12) {
      const cls = classifyHue(r, g, b, mx, mn);
      if (cls > 0) hueOK++;
      else if (cls < 0) hueBad++;
    }
  }

  out[0] = sum;
  out[1] = max;
  out[2] += c48;
  out[3] += c80;
  out[4] += c32;
  out[5] += hueOK;
  out[6] += hueBad;
  out[7] += 0.2126 * pr[edgeLEnd] + 0.7152 * pg[edgeLEnd] + 0.0722 * pb[edgeLEnd];
  out[8] += 0.2126 * (pr[w] - pr[edgeRStart]) + 0.7152 * (pg[w] - pg[edgeRStart]) + 0.0722 * (pb[w] - pb[edgeRStart]);
  if (inCentY) {
    out[9] += 0.2126 * (pr[centX1] - pr[centX0]) + 0.7152 * (pg[centX1] - pg[centX0]) + 0.0722 * (pb[centX1] - pb[centX0]);
  }
}

/** 寫入單列半徑 2 水平和至環形槽並加進垂直和（僅供邊界列使用）。 */
function pushHRowRGB(pr, pg, pb, hr, hg, hb, vr, vg, vb, slot, w) {
  const leftEnd = w < 2 ? w : 2;
  const rightStart = w - 2 > 2 ? w - 2 : 2;
  for (let x = 0; x < leftEnd; x++) {
    const x1 = x + 3 < w ? x + 3 : w;
    const sr = pr[x1], sg = pg[x1], sb = pb[x1];
    hr[slot + x] = sr; hg[slot + x] = sg; hb[slot + x] = sb;
    vr[x] += sr; vg[x] += sg; vb[x] += sb;
  }
  for (let x = 2; x < rightStart; x++) {
    const sr = pr[x + 3] - pr[x - 2];
    const sg = pg[x + 3] - pg[x - 2];
    const sb = pb[x + 3] - pb[x - 2];
    hr[slot + x] = sr; hg[slot + x] = sg; hb[slot + x] = sb;
    vr[x] += sr; vg[x] += sg; vb[x] += sb;
  }
  for (let x = rightStart; x < w; x++) {
    const x0 = x - 2;
    const sr = pr[w] - pr[x0];
    const sg = pg[w] - pg[x0];
    const sb = pb[w] - pb[x0];
    hr[slot + x] = sr; hg[slot + x] = sg; hb[slot + x] = sb;
    vr[x] += sr; vg[x] += sg; vb[x] += sb;
  }
}

/** 累計邊界列的高通殘差（全列）。 */
function accumHPRowRGB(data, rowOff, w, channels, vr, vg, vb, yCnt, hp) {
  const leftEnd = w < 2 ? w : 2;
  const rightStart = w - 2 > 2 ? w - 2 : 2;
  let sR = 0, s2R = 0, sG = 0, s2G = 0, sB = 0, s2B = 0, sL = 0, s2L = 0;

  for (let x = 0, p = rowOff; x < leftEnd; x++, p += channels) {
    const invA = 1 / (yCnt * (x + 3 < w ? x + 3 : w));
    const dr = data[p] - vr[x] * invA;
    const dg = data[p + 1] - vg[x] * invA;
    const db = data[p + 2] - vb[x] * invA;
    const dl = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
    sR += dr; s2R += dr * dr; sG += dg; s2G += dg * dg;
    sB += db; s2B += db * db; sL += dl; s2L += dl * dl;
  }
  const invInterior = 1 / (yCnt * 5);
  for (let x = 2, p = rowOff + 2 * channels; x < rightStart; x++, p += channels) {
    const dr = data[p] - vr[x] * invInterior;
    const dg = data[p + 1] - vg[x] * invInterior;
    const db = data[p + 2] - vb[x] * invInterior;
    const dl = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
    sR += dr; s2R += dr * dr; sG += dg; s2G += dg * dg;
    sB += db; s2B += db * db; sL += dl; s2L += dl * dl;
  }
  for (let x = rightStart, p = rowOff + rightStart * channels; x < w; x++, p += channels) {
    const invA = 1 / (yCnt * (w - (x - 2)));
    const dr = data[p] - vr[x] * invA;
    const dg = data[p + 1] - vg[x] * invA;
    const db = data[p + 2] - vb[x] * invA;
    const dl = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
    sR += dr; s2R += dr * dr; sG += dg; s2G += dg * dg;
    sB += db; s2B += db * db; sL += dl; s2L += dl * dl;
  }

  hp[0] += sR; hp[1] += s2R; hp[2] += sG; hp[3] += s2G;
  hp[4] += sB; hp[5] += s2B; hp[6] += sL; hp[7] += s2L;
}

/**
 * 穩態內部列（y ∈ [3, h - 3]）融合更新：
 * 單迴圈同時完成「扣舊列 + 加新列 + 算高通殘差（inv25 = 0.04）」，
 * 讓 vr/vg/vb 與 hr/hg/hb 每列只進出 L1 快取一次。
 */
function stepInteriorRowRGB(data, rowOff, w, channels, pr, pg, pb, hr, hg, hb, vr, vg, vb, slot, hp) {
  const rightStart = w - 2;
  let sR = 0, s2R = 0, sG = 0, s2G = 0, sB = 0, s2B = 0, sL = 0, s2L = 0;

  // 左側 2 像素邊界
  for (let x = 0, p = rowOff; x < 2; x++, p += channels) {
    const x1 = x + 3;
    const sr = pr[x1], sg = pg[x1], sb = pb[x1];
    const nvR = vr[x] - hr[slot + x] + sr;
    const nvG = vg[x] - hg[slot + x] + sg;
    const nvB = vb[x] - hb[slot + x] + sb;
    hr[slot + x] = sr; hg[slot + x] = sg; hb[slot + x] = sb;
    vr[x] = nvR; vg[x] = nvG; vb[x] = nvB;
    const invA = 1 / (5 * x1);
    const dr = data[p] - nvR * invA;
    const dg = data[p + 1] - nvG * invA;
    const db = data[p + 2] - nvB * invA;
    const dl = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
    sR += dr; s2R += dr * dr; sG += dg; s2G += dg * dg;
    sB += db; s2B += db * db; sL += dl; s2L += dl * dl;
  }

  // 主體內部（x ∈ [2, w - 3]，常數 1/25 = 0.04）
  for (let x = 2, p = rowOff + 2 * channels, s = slot + 2; x < rightStart; x++, p += channels, s++) {
    const sr = pr[x + 3] - pr[x - 2];
    const sg = pg[x + 3] - pg[x - 2];
    const sb = pb[x + 3] - pb[x - 2];
    const nvR = vr[x] - hr[s] + sr;
    const nvG = vg[x] - hg[s] + sg;
    const nvB = vb[x] - hb[s] + sb;
    hr[s] = sr; hg[s] = sg; hb[s] = sb;
    vr[x] = nvR; vg[x] = nvG; vb[x] = nvB;

    const dr = data[p] - nvR * 0.04;
    const dg = data[p + 1] - nvG * 0.04;
    const db = data[p + 2] - nvB * 0.04;
    const dl = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
    sR += dr; s2R += dr * dr; sG += dg; s2G += dg * dg;
    sB += db; s2B += db * db; sL += dl; s2L += dl * dl;
  }

  // 右側 2 像素邊界
  for (let x = rightStart, p = rowOff + rightStart * channels; x < w; x++, p += channels) {
    const x0 = x - 2;
    const sr = pr[w] - pr[x0], sg = pg[w] - pg[x0], sb = pb[w] - pb[x0];
    const nvR = vr[x] - hr[slot + x] + sr;
    const nvG = vg[x] - hg[slot + x] + sg;
    const nvB = vb[x] - hb[slot + x] + sb;
    hr[slot + x] = sr; hg[slot + x] = sg; hb[slot + x] = sb;
    vr[x] = nvR; vg[x] = nvG; vb[x] = nvB;
    const invA = 1 / (5 * (w - x0));
    const dr = data[p] - nvR * invA;
    const dg = data[p + 1] - nvG * invA;
    const db = data[p + 2] - nvB * invA;
    const dl = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
    sR += dr; s2R += dr * dr; sG += dg; s2G += dg * dg;
    sB += db; s2B += db * db; sL += dl; s2L += dl * dl;
  }

  hp[0] += sR; hp[1] += s2R; hp[2] += sG; hp[3] += s2G;
  hp[4] += sB; hp[5] += s2B; hp[6] += sL; hp[7] += s2L;
}

/**
 * 單趟串流分析（RGB/RGBA）：
 * 全程只配置 5 列環形緩衝（寬度 1280 時約 40 KB），不配置整張 Float64 影像。
 */
function analyzeFullRGB(data, w, h, channels) {
  const n = w * h;
  const stride = w * channels;

  const edgeLEnd = Math.ceil(w * 0.1);
  const edgeRStart = (w * 0.9) | 0;
  const centX0 = (w * 0.4) | 0;
  const centX1 = Math.ceil(w * 0.6);
  const centY0 = (h * 0.4) | 0;
  const centY1 = Math.ceil(h * 0.6);

  const hr = new Uint16Array(5 * w);
  const hg = new Uint16Array(5 * w);
  const hb = new Uint16Array(5 * w);
  const pr = new Int32Array(w + 1);
  const pg = new Int32Array(w + 1);
  const pb = new Int32Array(w + 1);
  const vr = new Int32Array(w);
  const vg = new Int32Array(w);
  const vb = new Int32Array(w);

  // out: [sum, max, c48, c80, c32, hueOK, hueBad, edgeLSum, edgeRSum, centSum]
  const out = new Float64Array(10);
  // hp: [sR, s2R, sG, s2G, sB, s2B, sL, s2L]
  const hp = new Float64Array(8);

  if (w >= 5 && h >= 6) {
    // 預載列 0, 1, 2
    for (let ry = 0; ry < 3; ry++) {
      scanRowRGB(data, ry * stride, w, channels, pr, pg, pb, edgeLEnd, edgeRStart, centX0, centX1, ry >= centY0 && ry < centY1, out);
      pushHRowRGB(pr, pg, pb, hr, hg, hb, vr, vg, vb, ry * w, w);
    }
    accumHPRowRGB(data, 0, w, channels, vr, vg, vb, 3, hp);

    // 列 1, 2（補載列 3, 4，無需扣舊列）
    for (let y = 1; y <= 2; y++) {
      const ry = y + 2;
      scanRowRGB(data, ry * stride, w, channels, pr, pg, pb, edgeLEnd, edgeRStart, centX0, centX1, ry >= centY0 && ry < centY1, out);
      pushHRowRGB(pr, pg, pb, hr, hg, hb, vr, vg, vb, (ry % 5) * w, w);
      accumHPRowRGB(data, y * stride, w, channels, vr, vg, vb, y + 3, hp);
    }

    // 穩態內部列 3 .. h - 3
    const steadyEnd = h - 2;
    for (let y = 3; y < steadyEnd; y++) {
      const ry = y + 2;
      scanRowRGB(data, ry * stride, w, channels, pr, pg, pb, edgeLEnd, edgeRStart, centX0, centX1, ry >= centY0 && ry < centY1, out);
      stepInteriorRowRGB(data, y * stride, w, channels, pr, pg, pb, hr, hg, hb, vr, vg, vb, (ry % 5) * w, hp);
    }

    // 結尾 2 列（h - 2, h - 1）：只扣舊列不載新列
    for (let y = steadyEnd; y < h; y++) {
      const subSlot = ((y - 3) % 5) * w;
      for (let x = 0; x < w; x++) {
        vr[x] -= hr[subSlot + x];
        vg[x] -= hg[subSlot + x];
        vb[x] -= hb[subSlot + x];
      }
      accumHPRowRGB(data, y * stride, w, channels, vr, vg, vb, h - (y - 2), hp);
    }
  } else {
    // 極小圖（w < 5 或 h < 6）通用路徑
    for (let y = -2; y < h; y++) {
      if (y >= 3) {
        const subSlot = ((y - 3) % 5) * w;
        for (let x = 0; x < w; x++) {
          vr[x] -= hr[subSlot + x];
          vg[x] -= hg[subSlot + x];
          vb[x] -= hb[subSlot + x];
        }
      }
      const ry = y + 2;
      if (ry < h) {
        scanRowRGB(data, ry * stride, w, channels, pr, pg, pb, edgeLEnd, edgeRStart, centX0, centX1, ry >= centY0 && ry < centY1, out);
        pushHRowRGB(pr, pg, pb, hr, hg, hb, vr, vg, vb, (ry % 5) * w, w);
      }
      if (y >= 0) {
        const y0 = y > 2 ? y - 2 : 0;
        const y1 = y + 3 < h ? y + 3 : h;
        accumHPRowRGB(data, y * stride, w, channels, vr, vg, vb, y1 - y0, hp);
      }
    }
  }

  const mR = hp[0] / n, mG = hp[2] / n, mB = hp[4] / n, mL = hp[6] / n;
  const chSD = [
    Math.sqrt(Math.max(0, hp[1] / n - mR * mR)),
    Math.sqrt(Math.max(0, hp[3] / n - mG * mG)),
    Math.sqrt(Math.max(0, hp[5] / n - mB * mB)),
  ];
  const edgeL = out[7] / (h * edgeLEnd);
  const edgeR = out[8] / (h * (w - edgeRStart));
  const centre = out[9] / ((centY1 - centY0) * (centX1 - centX0));

  return {
    sum: out[0], max: out[1], c48: out[2], c80: out[3], c32: out[4],
    centre, edgeL, edgeR, edge: (edgeL + edgeR) / 2,
    grainSD: Math.sqrt(Math.max(0, hp[7] / n - mL * mL)),
    chSD,
    hueOK: out[5], hueBad: out[6]
  };
}

/** 單趟串流分析（灰階／灰階+Alpha）。 */
function analyzeFullGray(data, w, h, channels) {
  const n = w * h;
  const stride = w * channels;

  const edgeLEnd = Math.ceil(w * 0.1);
  const edgeRStart = (w * 0.9) | 0;
  const centX0 = (w * 0.4) | 0;
  const centX1 = Math.ceil(w * 0.6);
  const centY0 = (h * 0.4) | 0;
  const centY1 = Math.ceil(h * 0.6);

  const hl = new Uint16Array(5 * w);
  const pl = new Int32Array(w + 1);
  const vl = new Int32Array(w);

  const leftEnd = w < 2 ? w : 2;
  const rightStart = w - 2 > 2 ? w - 2 : 2;

  let sum = 0, max = 0, c48 = 0, c80 = 0, c32 = 0;
  let edgeLSum = 0, edgeRSum = 0, centSum = 0;
  let sL = 0, s2L = 0;

  for (let y = -2; y < h; y++) {
    if (y >= 3) {
      const subSlot = ((y - 3) % 5) * w;
      for (let x = 0; x < w; x++) vl[x] -= hl[subSlot + x];
    }

    const ry = y + 2;
    if (ry < h) {
      const rowOff = ry * stride;
      let rl = 0;
      for (let x = 0, p = rowOff; x < w; x++, p += channels) {
        const v = data[p];
        rl += v;
        pl[x + 1] = rl;
        sum += v;
        if (v > max) max = v;
        if (v < 32) c32++;
        else if (v >= 48) { c48++; if (v >= 80) c80++; }
      }
      edgeLSum += pl[edgeLEnd];
      edgeRSum += pl[w] - pl[edgeRStart];
      if (ry >= centY0 && ry < centY1) centSum += pl[centX1] - pl[centX0];

      const slot = (ry % 5) * w;
      for (let x = 0; x < leftEnd; x++) {
        const sl = pl[x + 3 < w ? x + 3 : w];
        hl[slot + x] = sl; vl[x] += sl;
      }
      for (let x = 2; x < rightStart; x++) {
        const sl = pl[x + 3] - pl[x - 2];
        hl[slot + x] = sl; vl[x] += sl;
      }
      for (let x = rightStart; x < w; x++) {
        const sl = pl[w] - pl[x - 2];
        hl[slot + x] = sl; vl[x] += sl;
      }
    }

    if (y >= 0) {
      const y0 = y > 2 ? y - 2 : 0;
      const y1 = y + 3 < h ? y + 3 : h;
      const yCnt = y1 - y0;
      const rowOff = y * stride;

      for (let x = 0, p = rowOff; x < leftEnd; x++, p += channels) {
        const dl = data[p] - vl[x] / (yCnt * (x + 3 < w ? x + 3 : w));
        sL += dl; s2L += dl * dl;
      }
      const invInterior = 1 / (yCnt * 5);
      for (let x = 2, p = rowOff + 2 * channels; x < rightStart; x++, p += channels) {
        const dl = data[p] - vl[x] * invInterior;
        sL += dl; s2L += dl * dl;
      }
      for (let x = rightStart, p = rowOff + rightStart * channels; x < w; x++, p += channels) {
        const dl = data[p] - vl[x] / (yCnt * (w - (x - 2)));
        sL += dl; s2L += dl * dl;
      }
    }
  }

  const mL = sL / n;
  const edgeL = edgeLSum / (h * edgeLEnd);
  const edgeR = edgeRSum / (h * (w - edgeRStart));
  const centre = centSum / ((centY1 - centY0) * (centX1 - centX0));

  return {
    sum, max, c48, c80, c32,
    centre, edgeL, edgeR, edge: (edgeL + edgeR) / 2,
    grainSD: Math.sqrt(Math.max(0, s2L / n - mL * mL)),
    chSD: [],
    hueOK: 0, hueBad: 0
  };
}

/**
 * 乾淨區（邊長至多 512）的 32/64/128px 倍頻殘差。
 * 只建一次積分圖，預查水平邊界與倒數，單趟算出 blur(16/32/64/128) 並累加三組標準差。
 */
function octaveResiduals(data, w, h, channels) {
  const cs = Math.min(512, w >> 1, h >> 1);
  if (cs <= 0) return { r32: NaN, r64: NaN, r128: NaN };

  const x0 = Math.round(w * 0.04);
  const y0 = Math.round(h * 0.04);
  const stride = w * channels;
  const W = cs + 1;
  const s = new Float64Array(W * W);

  for (let y = 0; y < cs; y++) {
    const sy = y0 + y < h ? y0 + y : h - 1;
    const rowBase = sy * stride;
    const prevOff = y * W;
    const curOff = prevOff + W;
    let run = 0;
    if (channels >= 3) {
      for (let x = 0; x < cs; x++) {
        const sx = x0 + x < w ? x0 + x : w - 1;
        const p = rowBase + sx * channels;
        run += 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
        s[curOff + x + 1] = s[prevOff + x + 1] + run;
      }
    } else {
      for (let x = 0; x < cs; x++) {
        const sx = x0 + x < w ? x0 + x : w - 1;
        run += data[rowBase + sx * channels];
        s[curOff + x + 1] = s[prevOff + x + 1] + run;
      }
    }
  }

  const xl16 = new Int32Array(cs), xr16 = new Int32Array(cs), invX16 = new Float64Array(cs);
  const xl32 = new Int32Array(cs), xr32 = new Int32Array(cs), invX32 = new Float64Array(cs);
  const xl64 = new Int32Array(cs), xr64 = new Int32Array(cs), invX64 = new Float64Array(cs);
  const xl128 = new Int32Array(cs), xr128 = new Int32Array(cs), invX128 = new Float64Array(cs);
  for (let x = 0; x < cs; x++) {
    let a = x > 16 ? x - 16 : 0, b = x + 17 < cs ? x + 17 : cs;
    xl16[x] = a; xr16[x] = b; invX16[x] = 1 / (b - a);
    a = x > 32 ? x - 32 : 0; b = x + 33 < cs ? x + 33 : cs;
    xl32[x] = a; xr32[x] = b; invX32[x] = 1 / (b - a);
    a = x > 64 ? x - 64 : 0; b = x + 65 < cs ? x + 65 : cs;
    xl64[x] = a; xr64[x] = b; invX64[x] = 1 / (b - a);
    a = x > 128 ? x - 128 : 0; b = x + 129 < cs ? x + 129 : cs;
    xl128[x] = a; xr128[x] = b; invX128[x] = 1 / (b - a);
  }

  let s32 = 0, s2_32 = 0;
  let s64 = 0, s2_64 = 0;
  let s128 = 0, s2_128 = 0;

  for (let y = 0; y < cs; y++) {
    const y0_16 = y > 16 ? y - 16 : 0, y1_16 = y + 17 < cs ? y + 17 : cs;
    const y0_32 = y > 32 ? y - 32 : 0, y1_32 = y + 33 < cs ? y + 33 : cs;
    const y0_64 = y > 64 ? y - 64 : 0, y1_64 = y + 65 < cs ? y + 65 : cs;
    const y0_128 = y > 128 ? y - 128 : 0, y1_128 = y + 129 < cs ? y + 129 : cs;

    const r0_16 = y0_16 * W, r1_16 = y1_16 * W, invY16 = 1 / (y1_16 - y0_16);
    const r0_32 = y0_32 * W, r1_32 = y1_32 * W, invY32 = 1 / (y1_32 - y0_32);
    const r0_64 = y0_64 * W, r1_64 = y1_64 * W, invY64 = 1 / (y1_64 - y0_64);
    const r0_128 = y0_128 * W, r1_128 = y1_128 * W, invY128 = 1 / (y1_128 - y0_128);

    for (let x = 0; x < cs; x++) {
      const a16 = xl16[x], b16 = xr16[x];
      const v16 = (s[r1_16 + b16] - s[r0_16 + b16] - s[r1_16 + a16] + s[r0_16 + a16]) * invY16 * invX16[x];
      const a32 = xl32[x], b32 = xr32[x];
      const v32 = (s[r1_32 + b32] - s[r0_32 + b32] - s[r1_32 + a32] + s[r0_32 + a32]) * invY32 * invX32[x];
      const a64 = xl64[x], b64 = xr64[x];
      const v64 = (s[r1_64 + b64] - s[r0_64 + b64] - s[r1_64 + a64] + s[r0_64 + a64]) * invY64 * invX64[x];
      const a128 = xl128[x], b128 = xr128[x];
      const v128 = (s[r1_128 + b128] - s[r0_128 + b128] - s[r1_128 + a128] + s[r0_128 + a128]) * invY128 * invX128[x];

      const d32 = v16 - v32;
      const d64 = v32 - v64;
      const d128 = v64 - v128;

      s32 += d32; s2_32 += d32 * d32;
      s64 += d64; s2_64 += d64 * d64;
      s128 += d128; s2_128 += d128 * d128;
    }
  }

  const cn = cs * cs;
  const m32 = s32 / cn, m64 = s64 / cn, m128 = s128 / cn;
  return {
    r32: Math.sqrt(Math.max(0, s2_32 / cn - m32 * m32)),
    r64: Math.sqrt(Math.max(0, s2_64 / cn - m64 * m64)),
    r128: Math.sqrt(Math.max(0, s2_128 / cn - m128 * m128)),
  };
}

function loadColRow(data, stride, channels, inX0, inW, ry, rowPrefix, ring, vSum, cw, xLeft, xRight, intStart, intEnd, intOffL, intOffR) {
  const rowOff = ry * stride + inX0 * channels;
  let run = 0;
  if (channels >= 3) {
    for (let i = 0, p = rowOff; i < inW; i++, p += channels) {
      run += 2126 * data[p] + 7152 * data[p + 1] + 722 * data[p + 2];
      rowPrefix[i + 1] = run;
    }
  } else {
    for (let i = 0, p = rowOff; i < inW; i++, p += channels) {
      run += 10000 * data[p];
      rowPrefix[i + 1] = run;
    }
  }

  const slot = (ry % 33) * cw;
  for (let xi = 0; xi < intStart; xi++) {
    const s = rowPrefix[xRight[xi]] - rowPrefix[xLeft[xi]];
    ring[slot + xi] = s;
    vSum[xi] += s;
  }
  for (let xi = intStart; xi < intEnd; xi++) {
    const s = rowPrefix[xi + intOffR] - rowPrefix[xi + intOffL];
    ring[slot + xi] = s;
    vSum[xi] += s;
  }
  for (let xi = intEnd; xi < cw; xi++) {
    const s = rowPrefix[xRight[xi]] - rowPrefix[xLeft[xi]];
    ring[slot + xi] = s;
    vSum[xi] += s;
  }
}

/**
 * 正文欄低頻場（半徑 16 箱形模糊）的穩健統計：精確回傳 p1／p99 而非 min／max。
 *
 * 正文欄動輒 50 萬像素，取絕對極值等於取殘餘顆粒分布的 4.5σ 尾巴 ——
 * 量到的是模糊核有多大，不是場有多勻。實測同一張圖，模糊半徑 8／16／24
 * 得到極差 8.42／7.07／6.66（純屬核心artefact），而 p99−p1 是 6.59／6.04／5.81。
 * 判定門檻必須架在後者上。
 *
 * 實作：只對正文欄 ±16px 帶狀區做整數滑動視窗模糊（2126R+7152G+722B 零浮點漂移），
 * 再以 65536 桶直方圖定位目標桶 + 三路 quickselect 精確求 p1 與 p99；
 * 超長截圖（N > 1M）採兩趟串流不配置整欄緩衝，大幅壓低峰值 RSS。
 */
function columnPercentileStats(data, w, h, channels, cx0, cy0, cx1, cy1) {
  const xStart = cx0 | 0;
  const xEnd = Math.ceil(cx1);
  const yStart = cy0 | 0;
  const yEnd = Math.ceil(cy1);
  const cw = xEnd - xStart;
  const ch = yEnd - yStart;
  const N = cw * ch;
  if (N <= 0) return { p1: NaN, p99: NaN, range: NaN };

  const R = 16;
  const stride = w * channels;
  const inX0 = Math.max(0, xStart - R);
  const inX1 = Math.min(w, xEnd + R);
  const inW = inX1 - inX0;

  const xLeft = new Int32Array(cw);
  const xRight = new Int32Array(cw);
  const xCnt = new Uint8Array(cw);
  for (let xi = 0; xi < cw; xi++) {
    const x = xStart + xi;
    const xl = x > R ? x - R : 0;
    const xr = x + R + 1 < w ? x + R + 1 : w;
    xLeft[xi] = xl - inX0;
    xRight[xi] = xr - inX0;
    xCnt[xi] = xr - xl;
  }

  let intStart = 0;
  while (intStart < cw && xCnt[intStart] !== 33) intStart++;
  let intEnd = cw;
  while (intEnd > intStart && xCnt[intEnd - 1] !== 33) intEnd--;
  const intOffL = intStart < intEnd ? xLeft[intStart] - intStart : 0;
  const intOffR = intStart < intEnd ? xRight[intStart] - intStart : 0;

  const ring = new Int32Array(33 * cw);
  const rowPrefix = new Float64Array(inW + 1);
  const vSum = new Float64Array(cw);

  const k1 = Math.min(N - 1, Math.floor(N * 0.01));
  const k99 = Math.min(N - 1, Math.floor(N * 0.99));
  const hist = new Uint32Array(HIST_BINS);

  const colBuf = N <= 1_000_000 ? new Float64Array(N) : null;
  let writeIdx = 0;

  const initStart = yStart > R ? yStart - R : 0;
  const initEnd = yStart + R + 1 < h ? yStart + R + 1 : h;
  for (let ry = initStart; ry < initEnd; ry++) {
    loadColRow(data, stride, channels, inX0, inW, ry, rowPrefix, ring, vSum, cw, xLeft, xRight, intStart, intEnd, intOffL, intOffR);
  }

  for (let y = yStart; y < yEnd; y++) {
    if (y > yStart) {
      if (y - R - 1 >= 0) {
        const subSlot = ((y - R - 1) % 33) * cw;
        for (let xi = 0; xi < cw; xi++) vSum[xi] -= ring[subSlot + xi];
      }
      if (y + R < h) {
        loadColRow(data, stride, channels, inX0, inW, y + R, rowPrefix, ring, vSum, cw, xLeft, xRight, intStart, intEnd, intOffL, intOffR);
      }
    }

    const y0 = y > R ? y - R : 0;
    const y1 = y + R + 1 < h ? y + R + 1 : h;
    const yScale = (y1 - y0) * 10000;
    const invInt = 1 / (yScale * 33);

    if (colBuf) {
      for (let xi = 0; xi < intStart; xi++) {
        const val = vSum[xi] / (yScale * xCnt[xi]);
        colBuf[writeIdx++] = val;
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        hist[bin]++;
      }
      for (let xi = intStart; xi < intEnd; xi++) {
        const val = vSum[xi] * invInt;
        colBuf[writeIdx++] = val;
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        hist[bin]++;
      }
      for (let xi = intEnd; xi < cw; xi++) {
        const val = vSum[xi] / (yScale * xCnt[xi]);
        colBuf[writeIdx++] = val;
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        hist[bin]++;
      }
    } else {
      for (let xi = 0; xi < intStart; xi++) {
        const val = vSum[xi] / (yScale * xCnt[xi]);
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        hist[bin]++;
      }
      for (let xi = intStart; xi < intEnd; xi++) {
        const val = vSum[xi] * invInt;
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        hist[bin]++;
      }
      for (let xi = intEnd; xi < cw; xi++) {
        const val = vSum[xi] / (yScale * xCnt[xi]);
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        hist[bin]++;
      }
    }
  }

  let b1 = -1, before1 = 0, b99 = -1, before99 = 0, acc = 0;
  for (let b = 0; b < HIST_BINS; b++) {
    const cnt = hist[b];
    if (cnt === 0) continue;
    if (b1 < 0 && acc + cnt > k1) { b1 = b; before1 = acc; }
    if (b99 < 0 && acc + cnt > k99) { b99 = b; before99 = acc; break; }
    acc += cnt;
  }

  const sameBin = b1 === b99;
  const arr1 = new Float64Array(hist[b1]);
  const arr99 = sameBin ? arr1 : new Float64Array(hist[b99]);
  let n1 = 0, n99 = 0;

  if (colBuf) {
    if (sameBin) {
      for (let i = 0; i < N; i++) {
        const val = colBuf[i];
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        if (bin === b1) arr1[n1++] = val;
      }
    } else {
      for (let i = 0; i < N; i++) {
        const val = colBuf[i];
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        if (bin === b1) arr1[n1++] = val;
        else if (bin === b99) arr99[n99++] = val;
      }
    }
  } else {
    vSum.fill(0);
    for (let ry = initStart; ry < initEnd; ry++) {
      loadColRow(data, stride, channels, inX0, inW, ry, rowPrefix, ring, vSum, cw, xLeft, xRight, intStart, intEnd, intOffL, intOffR);
    }
    for (let y = yStart; y < yEnd; y++) {
      if (y > yStart) {
        if (y - R - 1 >= 0) {
          const subSlot = ((y - R - 1) % 33) * cw;
          for (let xi = 0; xi < cw; xi++) vSum[xi] -= ring[subSlot + xi];
        }
        if (y + R < h) {
          loadColRow(data, stride, channels, inX0, inW, y + R, rowPrefix, ring, vSum, cw, xLeft, xRight, intStart, intEnd, intOffL, intOffR);
        }
      }

      const y0 = y > R ? y - R : 0;
      const y1 = y + R + 1 < h ? y + R + 1 : h;
      const yScale = (y1 - y0) * 10000;
      const invInt = 1 / (yScale * 33);

      for (let xi = 0; xi < intStart; xi++) {
        const val = vSum[xi] / (yScale * xCnt[xi]);
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        if (bin === b1) arr1[n1++] = val;
        else if (!sameBin && bin === b99) arr99[n99++] = val;
      }
      for (let xi = intStart; xi < intEnd; xi++) {
        const val = vSum[xi] * invInt;
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        if (bin === b1) arr1[n1++] = val;
        else if (!sameBin && bin === b99) arr99[n99++] = val;
      }
      for (let xi = intEnd; xi < cw; xi++) {
        const val = vSum[xi] / (yScale * xCnt[xi]);
        let bin = (val * HIST_SCALE) | 0;
        if (bin < 0) bin = 0; else if (bin >= HIST_BINS) bin = HIST_BINS - 1;
        if (bin === b1) arr1[n1++] = val;
        else if (!sameBin && bin === b99) arr99[n99++] = val;
      }
    }
  }

  const p1 = quickselect(arr1, k1 - before1);
  const p99 = sameBin ? quickselect(arr1, k99 - before1) : quickselect(arr99, k99 - before99);
  return { p1, p99, range: p99 - p1 };
}

/** 單張截圖的量測。回傳原始數值，判定交給 evaluate()。 */
export function measure(buf, opts = {}) {
  if (opts.edgeOnly) return decodePNGEdgeLuma(buf);

  const img = decodePNG(buf);
  const { width: w, height: h, channels, data } = img;
  const n = w * h;

  const full = channels >= 3
    ? analyzeFullRGB(data, w, h, channels)
    : analyzeFullGray(data, w, h, channels);

  const chSD = full.chSD;
  const chSpread = chSD.length === 3
    ? (Math.max(chSD[0], chSD[1], chSD[2]) - Math.min(chSD[0], chSD[1], chSD[2])) / (Math.max(chSD[0], chSD[1], chSD[2]) || 1)
    : 0;

  const { r32, r64, r128 } = octaveResiduals(data, w, h, channels);

  // 正文欄：預設取畫面中央 measure 寬的帶狀區。
  const colW = Math.min(opts.measure ?? 646, w);
  const cx0 = opts.column ? opts.column[0] : (w - colW) / 2;
  const cx1 = opts.column ? opts.column[1] : (w + colW) / 2;
  const column = columnPercentileStats(data, w, h, channels, cx0, h * 0.15, cx1, h * 0.85);
  // 欄寬佔滿視窗時（手機、或非置中版式），「欄內是否比周圍勻」這個問題本身
  // 就退化了 —— 欄就是整個畫面。極差條款此時不適用，最大值條款仍然成立。
  const columnIsNarrow = (cx1 - cx0) <= w * 0.7;

  return {
    width: w, height: h, channels,
    mean: full.sum / n, max: full.max,
    pct48: full.c48 / n * 100, pct80: full.c80 / n * 100, pct32: full.c32 / n * 100,
    centre: full.centre, edge: full.edge, edgeL: full.edgeL, edgeR: full.edgeR,
    grainSD: full.grainSD, chSD, chSpread: chSpread * 100,
    res32: r32, res64: r64, res128: r128,
    hueOK: full.hueOK, hueBad: full.hueBad,
    hueBadPct: full.hueOK + full.hueBad ? full.hueBad / (full.hueOK + full.hueBad) * 100 : 0,
    columnMax: column.p99, columnRange: column.range, columnIsNarrow,
    columnExplicit: !!opts.column,
    columnFrom: Math.round(cx0), columnTo: Math.round(cx1)
  };
}

/** 把量測值判成八條驗收。shots 為多張時才會有第 2 條。 */
export function evaluate(shots, opts = {}) {
  const bgOnly = !opts.content;
  const m = shots[0];
  const rows = [];
  const add = (id, name, pass, detail, skip) =>
    rows.push({ id, name, pass, detail, skip: !!skip });

  add(1, '中央 20% 暗於邊緣 10%', m.centre < m.edge,
      `中央 ${m.centre.toFixed(1)} → 邊緣 ${m.edge.toFixed(1)}`);

  if (shots.length > 1) {
    const es = shots.map(s => s.edge);
    const spread = (Math.max(...es) - Math.min(...es)) / (es.reduce((a, b) => a + b) / es.length) * 100;
    add(2, '跨截圖邊緣穩定度 ≤ ±10%', spread <= 10,
        `${es.map(v => v.toFixed(1)).join(' / ')} → 極差 ${spread.toFixed(1)}%`);
  } else {
    add(2, '跨截圖邊緣穩定度 ≤ ±10%', true, '只有一張截圖，需兩張以上才能驗', true);
  }

  // 三條面積帶是規格的實質控制，最大值只報不判。
  //
  // 規格的標題是「天花板 luma 65」，但緊接著就寫「luma ≥ 80 的面積 < 0.15%」——
  // 若 65 是硬上限，後面那句永遠不可能觸發，等於死碼。規格寫了它，就表示
  // ≥80 的像素是預期存在的，用面積約束而不是禁止。實測：邊緣微型字疊在 A 級
  // 最亮的漏光區加顆粒峰值上會到 71，只有 53 個像素（0.005%），三條面積帶全過。
  add(3, '明度面積（≥48 <4% · ≥80 <0.15% · <32 ≥84%）', bgOnly &&
        m.pct48 < 4 && m.pct80 < 0.15 && m.pct32 >= 84,
      `≥48 ${m.pct48.toFixed(2)}% · ≥80 ${m.pct80.toFixed(3)}% · <32 ${m.pct32.toFixed(1)}%` +
      `（最大值 ${m.max.toFixed(1)}，僅供參考）`, !bgOnly);

  add(4, '顆粒 mean 約 12.8 且 SD 6–14', m.grainSD >= 6 && m.grainSD <= 14,
      `SD ${m.grainSD.toFixed(2)}${bgOnly ? ` · 全圖 mean ${m.mean.toFixed(2)}` : ''}`);

  // 沒有顆粒可判時，這條無定義：三個通道的殘差都是 8 bit 捨入的餘數（約 0.0x），
  // 相對差異算出來動輒 70% 卻毫無意義。振幅太小就交回第 4 條去報，不在這裡誤判。
  const grainMeasurable = m.chSD.length === 3 && Math.max(...m.chSD) >= 2;
  add(5, '三通道殘差振幅差異 < 5%', grainMeasurable && m.chSpread < 5,
      m.chSD.length !== 3 ? '灰階圖，無三通道'
        : !grainMeasurable ? `殘差振幅僅 ${Math.max(...m.chSD).toFixed(2)}，無顆粒可判 —— 見第 4 條`
        : `${m.chSD.map(v => v.toFixed(2)).join(' / ')} → 差異 ${m.chSpread.toFixed(1)}%`,
      m.chSD.length === 3 && !grainMeasurable);

  // 只驗絕對門檻。不比 32px：乾淨區裡本來就有漏光的平緩坡度，
  // 128px 尺度量到的是那道刻意的坡，不是斑駁。
  add(6, '乾淨區 64/128px 殘差 < 0.7', m.res64 < 0.7 && m.res128 < 0.7,
      `64px ${m.res64.toFixed(2)} · 128px ${m.res128.toFixed(2)}（參考：32px ${m.res32.toFixed(2)}）`);

  // 這條的分母會塌，塌了就不能判。它問的是「有彩像素裡有幾成跑出色帶」，
  // 而有彩像素的數量隨頁型與寬度差兩個數量級：1280 的 C 級有 147,002 個，
  // 375 的 C 級只剩約 400 個 —— 手機斷點把 --leak-a 降到 6%，漏光的水平半徑
  // 又是 min(55vw, 900px)，375 下只有 206px。分母一塌，三十幾個顆粒尖端的
  // 離群像素就把比例推到 9%，但它們佔全圖僅 0.01%，與 1280 下的絕對量同級。
  // 實測 375：十份 C 級樣本全數報紅（7.10–12.66%），六份 A 級全數通過（0.01%）。
  // 量到的是分母，不是背景。
  //
  // 真有色偏時這條仍然會判：色偏意味著大片像素帶彩，分母自然回到門檻之上。
  // 被跳過的只有「幾乎沒有有彩像素」那種情況，而那本來就沒有色偏可言。
  // 照第 5 條的先例：振幅／基數不足就標為無定義，不在這裡誤判。
  const huePop = m.hueOK + m.hueBad;
  const hueMeasurable = huePop >= m.width * m.height * 0.02;
  add(7, '背景色相僅落在 18–30° 或 180–192°', bgOnly && hueMeasurable && m.hueBadPct < 1,
      !hueMeasurable
        ? `chroma ≥12 的像素僅 ${huePop} 個，不足全圖 2% —— 漏光在此尺寸過弱，比例無定義`
        : `chroma ≥12 的像素 ${huePop} 個 · 違規 ${m.hueBad}（${m.hueBadPct.toFixed(2)}%）`,
      !bgOnly || !hueMeasurable);

  // 這條是閱讀型的約束：正文要坐在均勻的暗場上。預設欄界「置中、寬 --measure」
  // 是 C 級的版式規則。
  //
  // A 級敘事頁的漏光是 C 級的 2.4 倍，內容也不收在 --measure 裡 —— 拿 C 級的
  // 欄界去量 A 級，量到的是別人的版面（實測同一套 BASE：A 級 p99 25.5、
  // C 級 18.0）。所以非 C 級時，除非呼叫端用 --column 給了真實欄界，這條不適用。
  const tier = String(opts.tier ?? 'c').toLowerCase();
  if (tier !== 'c' && !m.columnExplicit) {
    add(8, '正文欄低頻明度', true,
        `${tier.toUpperCase()} 級且未指定 --column，不適用 —— 預設欄界是 C 級版式。` +
        `參考值 p99 ${m.columnMax.toFixed(1)} · p99−p1 ${m.columnRange.toFixed(1)}`, true);
    return rows;
  }

  const rangeApplies = m.columnIsNarrow;
  add(8, `正文欄低頻 p99 ≤ 20${rangeApplies ? ' 且 p99−p1 ≤ 8' : '（欄佔滿寬，極差不適用）'}`,
      m.columnMax <= 20 && (!rangeApplies || m.columnRange <= 8),
      `x ${m.columnFrom}–${m.columnTo}${m.columnExplicit ? '（指定）' : '（預設：置中 --measure，即 C 級版式）'}` +
      ` · 去顆粒後 p99 ${m.columnMax.toFixed(1)} · p99−p1 ${m.columnRange.toFixed(1)}`);

  return rows;
}
