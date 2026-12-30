import test from 'node:test';
import assert from 'node:assert/strict';
import { createProgress, expectedBytes, formatTimeLeft } from '../src/progress.js';

test('expects copied tracks at full size, converted audio at its new size, and faststart twice', () => {
  const audio = [{ codec: 'pcm_s16le', channels: 2, duration: 100, file: { size: 19_200_000 } }];
  assert.equal(expectedBytes({ videoSize: 1000, audio, format: 'mkv' }), 19_201_000);
  assert.equal(expectedBytes({ videoSize: 1000, audio, format: 'mp4' }), 2_401_000);
  assert.equal(expectedBytes({ videoSize: 1000, audio, format: 'mp4', faststart: true }), 4_802_000);
});

test('reports recent speed and the time left once there is enough to go on', () => {
  const update = createProgress(1_000_000);
  assert.deepEqual(update(0, 0), { fraction: 0, speed: null, secondsLeft: null });
  assert.equal(update(20_000, 2000).speed, null);
  assert.deepEqual(update(100_000, 10_000), { fraction: .1, speed: 10_000, secondsLeft: 90 });
  // The drive slows down, and the old speed is forgotten.
  for (let second = 11; second <= 30; second += 1) update(100_000 + (second - 10) * 1000, second * 1000);
  assert.equal(Math.round(update(121_000, 31_000).speed), 1000);
  assert.equal(update(1_100_000, 32_000).fraction, 1);
  assert.equal(update(1_100_000, 33_000).secondsLeft, null);
});

test('describes the time left', () => {
  assert.deepEqual([5, 89, 3599, 3600, 7500].map(formatTimeLeft), ['less than a minute left', 'about 1 min left', 'about 1 hr left', 'about 1 hr left', 'about 2 hr 5 min left']);
});
