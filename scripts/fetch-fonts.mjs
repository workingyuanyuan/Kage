// Fetch Google's frequency-split Noto Serif TC woff2 subsets and self-host them.
// Rewrites the @font-face src URLs to relative paths.
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import http2 from 'node:http2';
import { join } from 'node:path';

const {
  NGHTTP2_CANCEL,
  NGHTTP2_NO_ERROR,
  NGHTTP2_PROTOCOL_ERROR,
  NGHTTP2_REFUSED_STREAM,
} = http2.constants;

const USER_AGENT = 'Mozilla/5.0 Chrome/120';
const WOFF2_MAGIC = 0x774f4632; // 'wOF2'
const WOFF2_MIN_BYTES = 48;     // WOFF2 header size (W3C spec)
const MAX_H2_STREAMS = 100;
const H1_CONC = 24;
const STAT_CONC = 32;
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 100;
const TIMEOUT_MS = (() => {
  const v = Number(process.env.FETCH_FONTS_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 100 ? v : 15_000;
})();

const FATAL_TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_REVOKED',
]);

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const t = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(t);
    reject(signal.reason);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
});
const isRetryableStatus = (s) => s === 408 || s === 429 || (s >= 500 && s < 600);
const isFatalTlsError = (err) => {
  const code = err?.code || err?.cause?.code;
  return Boolean(code && FATAL_TLS_CODES.has(code));
};
const isH2ProtocolUnsupported = (err) => {
  const code = err?.code || '';
  const msg = err?.message || '';
  return (
    code === 'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL' ||
    code === 'ERR_HTTP2_ERROR' ||
    /no application protocol|alpn/i.test(msg)
  );
};

function makeRetryable(err, extra) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.retryable = true;
  if (extra) Object.assign(e, extra);
  return e;
}

function makeH2Unsupported(reason) {
  const e = new Error(reason);
  e.h2Unsupported = true;
  return e;
}

let tmpSeq = 0;
async function writeFileAtomic(dest, data) {
  const tmp = `${dest}.tmp.${process.pid}.${++tmpSeq}`;
  try {
    await writeFile(tmp, data, typeof data === 'string' ? 'utf8' : undefined);
    await rename(tmp, dest);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function existingValidSize(path) {
  let fh;
  try {
    fh = await open(path, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size < WOFF2_MIN_BYTES) return 0;
    const hdr = Buffer.allocUnsafe(12);
    const { bytesRead } = await fh.read(hdr, 0, 12, 0);
    if (bytesRead < 12) return 0;
    if (hdr.readUInt32BE(0) !== WOFF2_MAGIC) return 0;
    if (hdr.readUInt32BE(8) !== st.size) return 0;
    return st.size;
  } catch {
    return 0;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function connectH2(origin) {
  return new Promise((resolve, reject) => {
    const isHttps = origin.startsWith('https://');
    const client = http2.connect(origin, {
      settings: { initialWindowSize: 1024 * 1024, enablePush: false },
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(makeRetryable(new Error(`HTTP/2 connect timeout (${TIMEOUT_MS}ms) ${origin}`), {
        code: 'ETIMEDOUT',
      }));
    }, TIMEOUT_MS);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    client.once('connect', (_sess, socket) => {
      if (isHttps && socket && socket.alpnProtocol !== 'h2') {
        client.destroy();
        finish(makeH2Unsupported(`ALPN negotiated ${socket.alpnProtocol || 'none'}`));
        return;
      }
      try { client.setLocalWindowSize(16 * 1024 * 1024); } catch {}
      finish(null, client);
    });

    client.on('error', (err) => {
      if (!settled) {
        client.destroy();
        if (isH2ProtocolUnsupported(err)) {
          finish(makeH2Unsupported(err.message));
        } else if (isFatalTlsError(err)) {
          finish(err);
        } else {
          finish(makeRetryable(err));
        }
      }
    });

    client.once('close', () => {
      if (!settled) {
        finish(makeRetryable(new Error(`HTTP/2 session closed before connect: ${origin}`)));
      }
    });
  });
}

function fetchViaH2(session, url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    let req;
    try {
      req = session.request({
        ':method': 'GET',
        ':path': `${u.pathname}${u.search}`,
        'user-agent': USER_AGENT,
      });
    } catch (err) {
      reject(makeRetryable(err, { invalidateSession: true, session }));
      return;
    }

    const chunks = [];
    let totalLen = 0;
    let status = 0;
    let expectedLen = null;
    let redirect = false;
    let ended = false;
    let timedOut = false;
    let streamErr = null;

    req.setTimeout(TIMEOUT_MS, () => {
      timedOut = true;
      try { req.close(NGHTTP2_CANCEL); } catch {}
    });

    req.on('response', (headers) => {
      status = Number(headers[':status']) || 0;
      if (headers['content-length'] != null) {
        const n = Number(headers['content-length']);
        if (Number.isFinite(n) && n >= 0) expectedLen = n;
      }
      if (status >= 300 && status < 400 && headers.location) {
        redirect = true;
        try { req.close(NGHTTP2_CANCEL); } catch {}
      } else if (status !== 200) {
        try { req.close(NGHTTP2_CANCEL); } catch {}
      }
    });

    req.on('data', (chunk) => {
      chunks.push(chunk);
      totalLen += chunk.length;
    });

    req.on('end', () => {
      ended = true;
    });

    req.on('error', (err) => {
      if (!streamErr) streamErr = err;
    });

    req.on('close', () => {
      req.setTimeout(0);
      if (timedOut) {
        reject(makeRetryable(new Error(`timeout (${TIMEOUT_MS}ms) ${url}`), {
          code: 'ETIMEDOUT',
          timedOut: true,
          session,
        }));
        return;
      }
      if (redirect) {
        const e = new Error(`redirect ${status} ${url}`);
        e.useFetch = true;
        reject(e);
        return;
      }
      if (streamErr) {
        const refusedStream = req.rstCode === NGHTTP2_REFUSED_STREAM;
        const invalidateSession =
          streamErr.code === 'ERR_HTTP2_GOAWAY_SESSION' ||
          streamErr.code === 'ERR_HTTP2_SESSION_ERROR' ||
          streamErr.code === 'ERR_HTTP2_ERROR' ||
          streamErr.code === 'ECONNRESET';
        reject(makeRetryable(streamErr, { refusedStream, invalidateSession, session }));
        return;
      }
      if (status !== 200) {
        if (status === 0) {
          const refusedStream = req.rstCode === NGHTTP2_REFUSED_STREAM;
          reject(makeRetryable(new Error(`stream closed (rst=${req.rstCode}) ${url}`), {
            refusedStream,
            invalidateSession: session.closed || session.destroyed,
            session,
          }));
          return;
        }
        const err = new Error(`${status} ${url}`);
        if (isRetryableStatus(status)) reject(makeRetryable(err));
        else reject(err);
        return;
      }
      if (!ended || req.rstCode !== NGHTTP2_NO_ERROR) {
        reject(makeRetryable(new Error(`incomplete stream (rst=${req.rstCode}) ${url}`), {
          refusedStream: req.rstCode === NGHTTP2_REFUSED_STREAM,
          invalidateSession: session.closed || session.destroyed,
          session,
        }));
        return;
      }
      if (expectedLen !== null && totalLen !== expectedLen) {
        reject(makeRetryable(new Error(`truncated body (${totalLen}/${expectedLen}) ${url}`)));
        return;
      }
      resolve(Buffer.concat(chunks, totalLen));
    });

    req.end();
  });
}

async function fetchViaH1(url, signal) {
  let res;
  try {
    const reqSignal = signal
      ? AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal])
      : AbortSignal.timeout(TIMEOUT_MS);
    res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: reqSignal,
    });
  } catch (err) {
    if (isFatalTlsError(err)) throw err;
    throw makeRetryable(err);
  }
  if (!res.ok) {
    const err = new Error(`${res.status} ${url}`);
    if (isRetryableStatus(res.status)) throw makeRetryable(err);
    throw err;
  }
  try {
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    throw makeRetryable(err);
  }
}

const OUT = process.argv[2];
const CSS = process.argv[3];

const css = await readFile(CSS, 'utf8');
const filesDir = join(OUT, 'files');
await mkdir(filesDir, { recursive: true });

const faceRe = /@font-face\s*\{[\s\S]*?\}/g;
const faces = css.match(faceRe) ?? [];
console.log(`faces: ${faces.length}`);

const jobs = [];
for (const face of faces) {
  const weight = /font-weight:\s*(\d+)/.exec(face)?.[1];
  const url = /url\((https?:\/\/[^)]+\.woff2)\)/.exec(face)?.[1];
  if (!weight || !url) continue;
  // Most subsets carry a numeric index; the Latin/Cyrillic/Greek ones do not.
  const idx = /\.(\d+)\.woff2$/.exec(url)?.[1] ?? `x${/([A-Za-z0-9]{8})\.woff2$/.exec(url)[1]}`;
  const name = `noto-serif-tc-${weight}-${idx}.woff2`;
  jobs.push({ face, url, name, dest: join(filesDir, name) });
}

let done = 0;
let bytes = 0;
let skipped = 0;
const pending = [];

// Skip already-present, valid WOFF2 files (non-empty + valid magic + matching header length).
{
  let idx = 0;
  async function checkWorker() {
    while (idx < jobs.length) {
      const j = jobs[idx++];
      const size = await existingValidSize(j.dest);
      if (size > 0) {
        bytes += size;
        done++;
        skipped++;
      } else {
        pending.push(j);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(STAT_CONC, jobs.length) }, checkWorker));
}

async function downloadOrigin(origin, originJobs) {
  const isHttpPlain = origin.startsWith('http://');
  let session = null;
  let connecting = null;
  let h2Unsupported = false;
  let h2Succeeded = false;
  let maxStreams = MAX_H2_STREAMS;
  let aborted = false;
  let firstErr = null;
  let pumpFn = () => {};
  const abortCtrl = new AbortController();

  const closeSession = (s, destroy = false) => {
    if (!s) return;
    if (session === s) session = null;
    try {
      if (destroy) s.destroy();
      else {
        s.close();
        s.unref();
      }
    } catch {}
  };

  async function getSession() {
    if (h2Unsupported || aborted) return null;
    if (session && !session.closed && !session.destroyed && !session._draining) {
      return session;
    }
    if (!connecting) {
      connecting = connectH2(origin)
        .then((s) => {
          const applySettings = (rs) => {
            const limit = rs?.maxConcurrentStreams;
            if (Number.isFinite(limit) && limit > 0) {
              maxStreams = Math.max(1, Math.min(MAX_H2_STREAMS, limit));
              pumpFn();
            }
          };
          applySettings(s.remoteSettings);
          s.on('remoteSettings', applySettings);
          s.on('goaway', (errorCode) => {
            s._draining = true;
            if (session === s) session = null;
            if (errorCode === NGHTTP2_PROTOCOL_ERROR && !h2Succeeded) {
              h2Unsupported = true;
              closeSession(s, true);
              pumpFn();
            }
          });
          s.on('error', (err) => {
            s._draining = true;
            if (session === s) session = null;
            if (isH2ProtocolUnsupported(err) && !h2Succeeded) {
              h2Unsupported = true;
              pumpFn();
            }
          });
          s.on('close', () => {
            if (session === s) session = null;
          });
          if (aborted) {
            closeSession(s, true);
            return null;
          }
          session = s;
          return s;
        })
        .catch((err) => {
          if (err.h2Unsupported) {
            h2Unsupported = true;
            pumpFn();
            return null;
          }
          throw err;
        })
        .finally(() => {
          connecting = null;
        });
    }
    return connecting;
  }

  async function downloadJob(job) {
    let forceH1 = false;
    let h2FallbackCredited = false;
    for (let attempt = 0; ; attempt++) {
      if (aborted) throw firstErr ?? new Error('Aborted');
      try {
        let buf;
        const s = forceH1 ? null : await getSession();
        if (s && !h2Unsupported) {
          buf = await fetchViaH2(s, job.url);
          if (!h2Succeeded) {
            h2Succeeded = true;
            pumpFn();
          }
        } else {
          buf = await fetchViaH1(job.url, abortCtrl.signal);
        }
        await writeFileAtomic(job.dest, buf);
        bytes += buf.length;
        done++;
        if (done % 40 === 0) console.log(`  ${done}/${jobs.length}`);
        return;
      } catch (err) {
        if (err.useFetch && !forceH1) {
          forceH1 = true;
          attempt--;
          continue;
        }
        if (
          !h2Unsupported &&
          !h2Succeeded &&
          (err.h2Unsupported || isH2ProtocolUnsupported(err) || (isHttpPlain && err.invalidateSession))
        ) {
          h2Unsupported = true;
          closeSession(session, true);
          pumpFn();
          if (!h2FallbackCredited) {
            h2FallbackCredited = true;
            attempt--;
            continue;
          }
        }
        if (aborted || !err.retryable || attempt >= MAX_RETRIES) {
          throw err;
        }
        if (err.session && (err.invalidateSession || (err.timedOut && attempt >= 1))) {
          closeSession(err.session, true);
        }
        const base = err.refusedStream ? 25 : BASE_BACKOFF_MS * (3 ** attempt);
        const jitter = Math.floor(Math.random() * Math.max(25, Math.floor(base * 0.25)));
        await sleep(base + jitter, abortCtrl.signal);
      }
    }
  }

  try {
    // Establish initial session (or detect HTTP/1.1-only server) once before fanning out.
    try {
      await getSession();
    } catch (err) {
      if (!err.retryable) throw err;
    }

    await new Promise((resolve, reject) => {
      let nextIdx = 0;
      let inFlight = 0;
      let completed = 0;

      const currentLimit = () => {
        if (h2Unsupported) return H1_CONC;
        if (isHttpPlain && !h2Succeeded) return 1;
        return maxStreams;
      };

      const pump = () => {
        if (aborted) return;
        while (nextIdx < originJobs.length && inFlight < currentLimit()) {
          const job = originJobs[nextIdx++];
          inFlight++;
          downloadJob(job)
            .then(() => {
              inFlight--;
              completed++;
              if (completed === originJobs.length) resolve();
              else pump();
            })
            .catch((err) => {
              inFlight--;
              if (!aborted) {
                aborted = true;
                firstErr = err;
                abortCtrl.abort(err);
                reject(err);
              }
            });
        }
      };

      pumpFn = pump;
      pump();
    });
  } finally {
    closeSession(session, aborted);
  }
}

if (pending.length) {
  const byOrigin = new Map();
  for (const j of pending) {
    const origin = new URL(j.url).origin;
    let list = byOrigin.get(origin);
    if (!list) {
      list = [];
      byOrigin.set(origin, list);
    }
    list.push(j);
  }
  await Promise.all([...byOrigin].map(([origin, list]) => downloadOrigin(origin, list)));
}

let out = `/* Noto Serif TC — self-hosted, frequency-split subsets.
   Source: Google Fonts (fonts.gstatic.com), SIL Open Font License 1.1.
   ${jobs.length} subset files; the browser downloads only the ranges a page
   actually uses. Do not hand-edit — regenerate with scripts/fetch-fonts.mjs. */\n\n`;
for (const j of jobs) {
  out += j.face.replace(/url\(https?:\/\/[^)]+\.woff2\)/, `url(./files/${j.name})`) + '\n';
}
await writeFileAtomic(join(OUT, 'noto-serif-tc.css'), out);

const detail = skipped ? ` (${skipped} cached, ${done - skipped} downloaded)` : '';
console.log(`\ndone: ${done} files${detail}, ${(bytes / 1048576).toFixed(2)} MB`);
