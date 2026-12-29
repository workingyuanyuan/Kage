// 最小 PNG 編解碼器。只用 Node 內建 zlib，不引依賴。
//
// 解碼支援 8-bit、非交錯的 colour type 0/2/4/6（灰階、RGB、灰階+alpha、RGBA），
// 這涵蓋所有瀏覽器截圖與本專案自產的顆粒圖。遇到不支援的格式直接拋錯，
// 不做靜默降級 —— 驗收腳本讀錯格式而算出漂亮數字，比讀不到更糟。
import { deflateSync, inflateSync, crc32 as zlibCrc32 } from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const IEND_CHUNK = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);

const CHUNK_IHDR = 0x49484452;
const CHUNK_IDAT = 0x49444154;
const CHUNK_IEND = 0x49454E44;

const CHANNELS_BY_COLOR_TYPE = { 0: 1, 2: 3, 4: 2, 6: 4 };

const CRC_TABLE = zlibCrc32 ? null : (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  if (zlibCrc32) return zlibCrc32(buf) >>> 0;
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function parsePNG(buf) {
  if (
    buf.length < 8 ||
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47 ||
    buf[4] !== 0x0D || buf[5] !== 0x0A || buf[6] !== 0x1A || buf[7] !== 0x0A
  ) throw new Error('不是 PNG 檔');

  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0, hasIHDR = false;
  let firstIdat = null;
  let idat = null;
  let idatTotalLen = 0;

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.readUInt32BE(pos + 4);
    const dataStart = pos + 8;
    if (type === CHUNK_IHDR) {
      hasIHDR = true;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === CHUNK_IDAT) {
      const slice = buf.subarray(dataStart, dataStart + len);
      if (firstIdat === null) {
        firstIdat = slice;
      } else {
        if (idat === null) idat = [firstIdat];
        idat.push(slice);
      }
      idatTotalLen += len;
    } else if (type === CHUNK_IEND) {
      break;
    }
    pos += 12 + len;
  }

  if (!hasIHDR) throw new Error('缺少 IHDR');
  if (bitDepth !== 8) throw new Error(`只支援 8-bit，收到 ${bitDepth}-bit`);
  if (interlace !== 0) throw new Error('不支援交錯 PNG');
  const channels = CHANNELS_BY_COLOR_TYPE[colorType];
  if (!channels) throw new Error(`不支援 colour type ${colorType}`);

  const compressed = idat ? Buffer.concat(idat, idatTotalLen) : (firstIdat ?? Buffer.alloc(0));
  const raw = inflateSync(compressed);
  return { width, height, channels, raw };
}

function unfilterPaeth3(raw, rp, dst, op, prev, up, stride) {
  let a0 = 0, a1 = 0, a2 = 0;
  let c0 = 0, c1 = 0, c2 = 0;
  const end = op + stride;
  for (let o = op, r = rp, u = up; o < end; o += 3, r += 3, u += 3) {
    let b = prev[u];
    let pa = b - c0, pb = a0 - c0, pc = pa + pb;
    pa = pa < 0 ? -pa : pa; pb = pb < 0 ? -pb : pb; pc = pc < 0 ? -pc : pc;
    a0 = (raw[r] + (pa <= pb && pa <= pc ? a0 : pb <= pc ? b : c0)) & 0xFF;
    dst[o] = a0; c0 = b;

    b = prev[u + 1];
    pa = b - c1; pb = a1 - c1; pc = pa + pb;
    pa = pa < 0 ? -pa : pa; pb = pb < 0 ? -pb : pb; pc = pc < 0 ? -pc : pc;
    a1 = (raw[r + 1] + (pa <= pb && pa <= pc ? a1 : pb <= pc ? b : c1)) & 0xFF;
    dst[o + 1] = a1; c1 = b;

    b = prev[u + 2];
    pa = b - c2; pb = a2 - c2; pc = pa + pb;
    pa = pa < 0 ? -pa : pa; pb = pb < 0 ? -pb : pb; pc = pc < 0 ? -pc : pc;
    a2 = (raw[r + 2] + (pa <= pb && pa <= pc ? a2 : pb <= pc ? b : c2)) & 0xFF;
    dst[o + 2] = a2; c2 = b;
  }
}

function unfilterPaeth4(raw, rp, dst, op, prev, up, stride) {
  let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
  let c0 = 0, c1 = 0, c2 = 0, c3 = 0;
  const end = op + stride;
  for (let o = op, r = rp, u = up; o < end; o += 4, r += 4, u += 4) {
    let b = prev[u];
    let pa = b - c0, pb = a0 - c0, pc = pa + pb;
    pa = pa < 0 ? -pa : pa; pb = pb < 0 ? -pb : pb; pc = pc < 0 ? -pc : pc;
    a0 = (raw[r] + (pa <= pb && pa <= pc ? a0 : pb <= pc ? b : c0)) & 0xFF;
    dst[o] = a0; c0 = b;

    b = prev[u + 1];
    pa = b - c1; pb = a1 - c1; pc = pa + pb;
    pa = pa < 0 ? -pa : pa; pb = pb < 0 ? -pb : pb; pc = pc < 0 ? -pc : pc;
    a1 = (raw[r + 1] + (pa <= pb && pa <= pc ? a1 : pb <= pc ? b : c1)) & 0xFF;
    dst[o + 1] = a1; c1 = b;

    b = prev[u + 2];
    pa = b - c2; pb = a2 - c2; pc = pa + pb;
    pa = pa < 0 ? -pa : pa; pb = pb < 0 ? -pb : pb; pc = pc < 0 ? -pc : pc;
    a2 = (raw[r + 2] + (pa <= pb && pa <= pc ? a2 : pb <= pc ? b : c2)) & 0xFF;
    dst[o + 2] = a2; c2 = b;

    b = prev[u + 3];
    pa = b - c3; pb = a3 - c3; pc = pa + pb;
    pa = pa < 0 ? -pa : pa; pb = pb < 0 ? -pb : pb; pc = pc < 0 ? -pc : pc;
    a3 = (raw[r + 3] + (pa <= pb && pa <= pc ? a3 : pb <= pc ? b : c3)) & 0xFF;
    dst[o + 3] = a3; c3 = b;
  }
}

function unfilterSub3(raw, rp, dst, op, stride) {
  let a0 = 0, a1 = 0, a2 = 0;
  const end = op + stride;
  for (let o = op, r = rp; o < end; o += 3, r += 3) {
    a0 = (raw[r] + a0) & 0xFF; dst[o] = a0;
    a1 = (raw[r + 1] + a1) & 0xFF; dst[o + 1] = a1;
    a2 = (raw[r + 2] + a2) & 0xFF; dst[o + 2] = a2;
  }
}

function unfilterSub4(raw, rp, dst, op, stride) {
  let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
  const end = op + stride;
  for (let o = op, r = rp; o < end; o += 4, r += 4) {
    a0 = (raw[r] + a0) & 0xFF; dst[o] = a0;
    a1 = (raw[r + 1] + a1) & 0xFF; dst[o + 1] = a1;
    a2 = (raw[r + 2] + a2) & 0xFF; dst[o + 2] = a2;
    a3 = (raw[r + 3] + a3) & 0xFF; dst[o + 3] = a3;
  }
}

function unfilterAvg3(raw, rp, dst, op, prev, up, stride) {
  let a0 = 0, a1 = 0, a2 = 0;
  const end = op + stride;
  for (let o = op, r = rp, u = up; o < end; o += 3, r += 3, u += 3) {
    a0 = (raw[r] + ((a0 + prev[u]) >> 1)) & 0xFF; dst[o] = a0;
    a1 = (raw[r + 1] + ((a1 + prev[u + 1]) >> 1)) & 0xFF; dst[o + 1] = a1;
    a2 = (raw[r + 2] + ((a2 + prev[u + 2]) >> 1)) & 0xFF; dst[o + 2] = a2;
  }
}

function unfilterAvg4(raw, rp, dst, op, prev, up, stride) {
  let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
  const end = op + stride;
  for (let o = op, r = rp, u = up; o < end; o += 4, r += 4, u += 4) {
    a0 = (raw[r] + ((a0 + prev[u]) >> 1)) & 0xFF; dst[o] = a0;
    a1 = (raw[r + 1] + ((a1 + prev[u + 1]) >> 1)) & 0xFF; dst[o + 1] = a1;
    a2 = (raw[r + 2] + ((a2 + prev[u + 2]) >> 1)) & 0xFF; dst[o + 2] = a2;
    a3 = (raw[r + 3] + ((a3 + prev[u + 3]) >> 1)) & 0xFF; dst[o + 3] = a3;
  }
}

function unfilterRow(raw, rp, dst, op, prev, up, stride, ch, filter, hasUp) {
  if (filter === 0) {
    raw.copy(dst, op, rp, rp + stride);
  } else if (filter === 1) {
    if (ch === 3) unfilterSub3(raw, rp, dst, op, stride);
    else if (ch === 4) unfilterSub4(raw, rp, dst, op, stride);
    else {
      for (let i = 0; i < ch; i++) dst[op + i] = raw[rp + i];
      for (let i = ch; i < stride; i++) dst[op + i] = raw[rp + i] + dst[op + i - ch];
    }
  } else if (filter === 2) {
    if (!hasUp) {
      raw.copy(dst, op, rp, rp + stride);
    } else {
      for (let o = op, r = rp, u = up, end = op + stride; o < end; o++, r++, u++) {
        dst[o] = raw[r] + prev[u];
      }
    }
  } else if (filter === 3) {
    if (!hasUp) {
      for (let i = 0; i < ch; i++) dst[op + i] = raw[rp + i];
      for (let i = ch; i < stride; i++) dst[op + i] = raw[rp + i] + (dst[op + i - ch] >> 1);
    } else if (ch === 3) {
      unfilterAvg3(raw, rp, dst, op, prev, up, stride);
    } else if (ch === 4) {
      unfilterAvg4(raw, rp, dst, op, prev, up, stride);
    } else {
      for (let i = 0; i < ch; i++) dst[op + i] = raw[rp + i] + (prev[up + i] >> 1);
      for (let i = ch; i < stride; i++) dst[op + i] = raw[rp + i] + ((dst[op + i - ch] + prev[up + i]) >> 1);
    }
  } else if (filter === 4) {
    if (!hasUp) {
      if (ch === 3) unfilterSub3(raw, rp, dst, op, stride);
      else if (ch === 4) unfilterSub4(raw, rp, dst, op, stride);
      else {
        for (let i = 0; i < ch; i++) dst[op + i] = raw[rp + i];
        for (let i = ch; i < stride; i++) dst[op + i] = raw[rp + i] + dst[op + i - ch];
      }
    } else if (ch === 3) {
      unfilterPaeth3(raw, rp, dst, op, prev, up, stride);
    } else if (ch === 4) {
      unfilterPaeth4(raw, rp, dst, op, prev, up, stride);
    } else {
      for (let i = 0; i < ch; i++) dst[op + i] = raw[rp + i] + prev[up + i];
      for (let o = op + ch, r = rp + ch, u = up + ch, end = op + stride; o < end; o++, r++, u++) {
        const a = dst[o - ch], b = prev[u], c = prev[u - ch];
        const pa0 = b - c, pb0 = a - c, pc0 = pa0 + pb0;
        const pa = pa0 < 0 ? -pa0 : pa0;
        const pb = pb0 < 0 ? -pb0 : pb0;
        const pc = pc0 < 0 ? -pc0 : pc0;
        dst[o] = raw[r] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
    }
  } else {
    throw new Error(`未知的 filter ${filter}`);
  }
}

/** 解碼 PNG，回傳 { width, height, channels, data }（data 為逐像素交錯的 8-bit 樣本）。 */
export function decodePNG(buf) {
  const { width, height, channels, raw } = parsePNG(buf);
  const stride = width * channels;
  // 每列解濾波後的寫入位址 op = y * stride 恆小於讀取位址 rp = y * (stride + 1) + 1，
  // 原地解濾波省下整張未壓縮影像的額外配置。
  let rp = 0;
  let op = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    unfilterRow(raw, rp, raw, op, raw, op - stride, stride, channels, filter, y > 0);
    rp += stride;
    op += stride;
  }
  return { width, height, channels, data: raw.subarray(0, height * stride) };
}

/** 只解碼左右各 10% 邊緣區域的明度均值（供多張背景驗收第 2 條使用，不配置全圖緩衝）。 */
export function decodePNGEdgeLuma(buf) {
  const { width, height, channels, raw } = parsePNG(buf);
  const stride = width * channels;
  let cur = Buffer.allocUnsafe(stride);
  let prev = Buffer.allocUnsafe(stride);

  const edgeLEnd = Math.ceil(width * 0.1);
  const edgeRStart = (width * 0.9) | 0;
  let sumL = 0;
  let sumR = 0;
  let rp = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    unfilterRow(raw, rp, cur, 0, prev, 0, stride, channels, filter, y > 0);
    rp += stride;

    if (channels === 1 || channels === 2) {
      for (let x = 0, p = 0; x < edgeLEnd; x++, p += channels) sumL += cur[p];
      for (let x = edgeRStart, p = edgeRStart * channels; x < width; x++, p += channels) sumR += cur[p];
    } else {
      for (let x = 0, p = 0; x < edgeLEnd; x++, p += channels) {
        sumL += 0.2126 * cur[p] + 0.7152 * cur[p + 1] + 0.0722 * cur[p + 2];
      }
      for (let x = edgeRStart, p = edgeRStart * channels; x < width; x++, p += channels) {
        sumR += 0.2126 * cur[p] + 0.7152 * cur[p + 1] + 0.0722 * cur[p + 2];
      }
    }

    const tmp = prev; prev = cur; cur = tmp;
  }

  const edgeL = sumL / (height * edgeLEnd);
  const edgeR = sumR / (height * (width - edgeRStart));
  return { width, height, channels, edgeL, edgeR, edge: (edgeL + edgeR) / 2 };
}

/** 把解碼結果轉成 Rec.709 luma 的 Float64Array。 */
export function toLuma({ width, height, channels, data }) {
  const n = width * height;
  const out = new Float64Array(n);
  if (channels === 1) {
    for (let i = 0; i < n; i++) out[i] = data[i];
  } else if (channels === 2) {
    for (let i = 0, p = 0; i < n; i++, p += 2) out[i] = data[p];
  } else if (channels === 3) {
    for (let i = 0, p = 0; i < n; i++, p += 3) {
      out[i] = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
    }
  } else {
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      out[i] = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
    }
  }
  return out;
}

function packScanlines(width, height, rowBytes, samples) {
  const raw = Buffer.allocUnsafe((rowBytes + 1) * height);
  if (Buffer.isBuffer(samples)) {
    for (let y = 0, dst = 0, src = 0; y < height; y++, dst += rowBytes + 1, src += rowBytes) {
      raw[dst] = 0;
      samples.copy(raw, dst + 1, src, src + rowBytes);
    }
  } else if (samples instanceof Uint8Array) {
    for (let y = 0, dst = 0, src = 0; y < height; y++, dst += rowBytes + 1, src += rowBytes) {
      raw[dst] = 0;
      raw.set(samples.subarray(src, src + rowBytes), dst + 1);
    }
  } else {
    let p = 0;
    for (let y = 0; y < height; y++) {
      raw[p++] = 0;
      const base = y * rowBytes;
      for (let x = 0; x < rowBytes; x++) raw[p++] = samples[base + x];
    }
  }
  return raw;
}

/** 編碼 8-bit 灰階 PNG。 */
export function encodeGray8(width, height, samples) {
  const raw = packScanlines(width, height, width, samples);
  return assemble(width, height, 8, 0, deflateSync(raw, { level: 9 }));
}

/** 編碼 8-bit RGB PNG。 */
export function encodeRGB8(width, height, samples) {
  const raw = packScanlines(width, height, width * 3, samples);
  return assemble(width, height, 8, 2, deflateSync(raw, { level: 9 }));
}

function assemble(width, height, bitDepth, colorType, idat) {
  const idatLen = idat.length;
  const out = Buffer.allocUnsafe(57 + idatLen);
  SIG.copy(out, 0);

  // IHDR (offset 8..32)
  out.writeUInt32BE(13, 8);
  out.writeUInt32BE(CHUNK_IHDR, 12);
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  out[24] = bitDepth;
  out[25] = colorType;
  out[26] = 0;
  out[27] = 0;
  out[28] = 0;
  out.writeUInt32BE(crc32(out.subarray(12, 29)), 29);

  // IDAT (offset 33..45+idatLen-1)
  out.writeUInt32BE(idatLen, 33);
  out.writeUInt32BE(CHUNK_IDAT, 37);
  idat.copy(out, 41);
  out.writeUInt32BE(crc32(out.subarray(37, 41 + idatLen)), 41 + idatLen);

  // IEND (offset 45+idatLen..56+idatLen)
  IEND_CHUNK.copy(out, 45 + idatLen);
  return out;
}
