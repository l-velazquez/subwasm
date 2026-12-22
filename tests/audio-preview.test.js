import test from 'node:test';
import assert from 'node:assert/strict';
import { audioPosition } from '../src/audio-preview.js';

test('follows the video, and is silent before the audio starts and after it ends', () => {
  assert.equal(audioPosition(10, 0, 60), 10);
  assert.equal(audioPosition(10, 2.5, 60), 7.5);
  assert.equal(audioPosition(10, -2.5, 60), 12.5);
  assert.equal(audioPosition(2, 2.5, 60), null);
  assert.equal(audioPosition(60, 0, 60), null);
  assert.equal(audioPosition(3, 0, NaN), 3, 'plays before the duration is known');
});
