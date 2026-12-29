import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, measure, measureEdge } from './bg.mjs';
import { encodeGray8, encodeRGB8 } from './png.mjs';

const width = 271, height = 269;
const rgb = encodeRGB8(width, height, Uint8Array.from({ length: width * height * 3 }, (_, i) => {
  const x = Math.floor(i / 3) % width;
  const y = Math.floor(i / (3 * width));
  return (x * x + y * 71 + 51 * (i % 3)) % 256;
}));
const gray = encodeGray8(11, 9, Uint8Array.from({ length: 99 }, (_, i) => {
  const x = i % 11;
  const y = Math.floor(i / 11);
  return x * x + y * 3;
}));
const invalid = Buffer.from('not a PNG');

test('edge-only measurements match full measurements at odd widths', () => {
  for (const buf of [rgb, gray]) {
    const { width, height, edge } = measure(buf);
    assert.deepEqual(measureEdge(buf), { width, height, edge });
  }
  // At width 11 the left edge contains x=0,1 and the right edge x=9,10.
  assert.equal(measureEdge(gray).edge, 57.5);
});

test('clean-crop octave residuals match the original measurements exactly', () => {
  const { res32, res64, res128 } = measure(rgb);
  assert.deepEqual([res32, res64, res128], [
    0.4793502027978615, 0.23169716684976896, 0.08584810155235156
  ]);
});

test('both measurement paths reject invalid PNG input', () => {
  assert.throws(() => measure(invalid), /不是 PNG 檔/);
  assert.throws(() => measureEdge(invalid), /不是 PNG 檔/);
});

test('bg CLI matches full measurements for all shots and rejects an invalid later shot', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kage-bg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../kage.mjs', import.meta.url));
  const first = join(dir, 'first.png');
  const second = join(dir, 'second.png');
  writeFileSync(first, rgb);
  writeFileSync(second, gray);

  const run = () => spawnSync(process.execPath, [
    cli, 'bg', first, second, '--content', '--tier', 'b', '--column', '31,147'
  ], { encoding: 'utf8' });
  const opts = { content: true, tier: 'b', column: [31, 147] };
  const rows = evaluate([measure(rgb, opts), measure(gray, opts)], opts);
  const expected = rows.map(row => {
    const mark = row.skip ? '  —' : row.pass ? '  ✓' : '  ✗';
    return `${mark} ${String(row.id).padStart(2)}. ${row.name}\n        ${row.detail}`;
  });
  const result = run();
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  assert.equal(result.status, Number(rows.some(row => !row.skip && !row.pass)));
  assert.ok(result.stdout.includes(`  ${first}  271×269\n  ${second}  11×9`));
  assert.ok(result.stdout.endsWith(`${expected.join('\n')}\n\n`));

  writeFileSync(second, invalid);
  const failure = run();
  assert.ifError(failure.error);
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /不是 PNG 檔/);
  assert.ok(failure.stdout.includes(`  ${first}  271×269`));
  assert.ok(!failure.stdout.includes(second));
});
