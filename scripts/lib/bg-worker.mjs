import { readFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { measure } from './bg.mjs';

parentPort.on('message', ({ idx, path }) => {
  try {
    const result = measure(readFileSync(path), { edgeOnly: true });
    parentPort.postMessage({ idx, result });
  } catch (err) {
    parentPort.postMessage({ idx, error: err?.message ?? String(err) });
  }
});
