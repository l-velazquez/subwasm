import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// These print through a log callback that ignores the log level. The engine keeps
// it for every later command, so exports would send the page each debug line.
const FLOODS = ['version', 'buildconf', 'h', '?', 'help', '-help'];

test('the engine startup check leaves FFmpeg’s log level working', async () => {
  const source = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const check = source.match(/ffmpeg\.exec\(\[([^\]]*)\]\) !== 0\) throw new Error\('The FFmpeg engine did not pass its startup check/);
  assert.ok(check, 'update this test if the startup check moves');
  const args = [...check[1].matchAll(/'([^']*)'/g)].map((match) => match[1]);
  assert.ok(args.length);
  for (const option of FLOODS) assert.ok(!args.includes(`-${option}`), `-${option} floods the page with log lines`);
});
