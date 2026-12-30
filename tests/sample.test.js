import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SAMPLE } from '../src/sample.js';
import { formatTime } from '../src/subtitles.js';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url));
const page = String(await read('index.html'));

test('the sample details match the video they stand in for', async () => {
  const video = await read('public/demo/sunset.mp4');
  assert.equal(video.length, SAMPLE.size);
  const movie = video.indexOf('mvhd') + 4;
  assert.equal(video[movie], 0, 'expected a version 0 movie header');
  assert.equal(video.readUInt32BE(movie + 16) / video.readUInt32BE(movie + 12), SAMPLE.duration);
  // The first track header ends with the picture size in 16.16 fixed point.
  const track = video.indexOf('tkhd') + 4;
  assert.equal(video[track], 0, 'expected a version 0 track header');
  assert.deepEqual([video.readUInt32BE(track + 76) / 65536, video.readUInt32BE(track + 80) / 65536], [SAMPLE.width, SAMPLE.height]);
});

test('the page shows the sample without downloading its video', async () => {
  const tag = page.match(/<video[^>]*>/)[0];
  assert.match(tag, /preload="none"/);
  assert.doesNotMatch(tag, /\ssrc=/);
  assert.ok(page.includes(`id="play-time">${formatTime(SAMPLE.start)}<`));
  assert.ok(page.includes(`id="duration">${formatTime(SAMPLE.duration)}<`));
});

test('the poster is a small WebP with the shape of the video', async () => {
  const path = page.match(/poster="\/([^"]+)"/)[1];
  assert.ok(String(await read('src/main.js')).includes(path), 'main.js should restore the same poster');
  const poster = await read(`public/${path}`);
  assert.equal(poster.toString('latin1', 8, 16), 'WEBPVP8 ');
  assert.deepEqual([poster.readUInt16LE(26) & 0x3fff, poster.readUInt16LE(28) & 0x3fff], [SAMPLE.width, SAMPLE.height]);
  assert.ok(poster.length < 100_000, `poster is ${poster.length} bytes`);
});
