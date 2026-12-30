import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceReader, MAX_CACHED, MAX_WINDOW } from '../src/source-reader.js';

const KB = 1024;
const byteAt = (file, position) => (file.id * 31 + position * 7 + (position >> 10)) & 255;
function setup() {
  const loads = [];
  const reader = createSourceReader((file, start, end) => {
    if (file.broken) throw new DOMException('Gone', 'NotReadableError');
    loads.push(end - start);
    return Uint8Array.from({ length: end - start }, (_, index) => byteAt(file, start + index));
  });
  const read = (file, position, length) => {
    const target = new Uint8Array(length + 2);
    const count = reader.read(file, target, 1, length, position);
    assert.equal(count, Math.max(0, Math.min(length, file.size - position)));
    for (const index of [0, count >> 1, count - 1]) if (count) assert.equal(target[index + 1], byteAt(file, position + index));
    assert.equal(target[0], 0);
    assert.equal(target[count + 1], 0, 'nothing is written past the request');
  };
  return { reader, loads, read, total: () => loads.reduce((sum, size) => sum + size, 0) };
}

test('reads ahead in growing steps when a file is read in order', () => {
  const { loads, read, total } = setup();
  const file = { id: 1, size: 8 * MAX_WINDOW + 5 };
  for (let position = 0; position < file.size; position += 32 * KB) read(file, position, 32 * KB);
  assert.deepEqual(loads.slice(0, 4), [32 * KB, 128 * KB, 512 * KB, MAX_WINDOW]);
  assert.ok(loads.length < 14, `${loads.length} loads instead of 257`);
  assert.equal(total(), file.size, 'nothing is read twice');
  read(file, file.size, 32 * KB);
  read(file, file.size + 10, 32 * KB);
});

test('loads no more than requested for jumps', () => {
  const { loads, read } = setup();
  const file = { id: 1, size: 64 * MAX_WINDOW };
  for (const index of [40, 3, 61, 17, 0, 50]) read(file, index * MAX_WINDOW + 11, 32 * KB);
  assert.deepEqual(loads, Array(6).fill(32 * KB));
});

test('keeps a window for each place that is read side by side', () => {
  const { read, total, loads } = setup();
  // One movie read at two places, plus 20 audio files.
  const movie = { id: 0, size: 24 * MAX_WINDOW };
  const places = [[movie, 0], [movie, 12 * MAX_WINDOW], ...Array.from({ length: 20 }, (_, index) => [{ id: index + 1, size: 2 * MAX_WINDOW }, 0])];
  for (let step = 0; step < 64; step += 1) for (const [file, base] of places) read(file, base + step * 32 * KB, 32 * KB);
  const requested = 64 * 32 * KB * places.length;
  assert.ok(total() <= requested * 1.2, 'windows are not dropped and loaded again');
  assert.ok(loads.length <= places.length * 6, `${loads.length} loads for ${64 * places.length} requests`);
});

test('stays within its memory limit without rereading when too many files are open', () => {
  const { read, total, loads } = setup();
  const files = Array.from({ length: 60 }, (_, id) => ({ id, size: MAX_CACHED }));
  for (let step = 0; step < 48; step += 1) for (const file of files) read(file, step * 32 * KB, 32 * KB);
  const requested = 48 * 32 * KB * files.length;
  assert.ok(total() < requested * 2, `${(total() / requested).toFixed(1)} times the requested bytes`);
  assert.ok(loads.length <= 48 * files.length);
});

test('drops the windows used longest ago once the limit is reached', () => {
  const { loads, read } = setup();
  const files = Array.from({ length: MAX_CACHED / MAX_WINDOW + 1 }, (_, id) => ({ id, size: MAX_WINDOW }));
  for (const file of files) read(file, 0, MAX_WINDOW);
  const before = loads.length;
  read(files.at(-1), 0, 10);
  read(files[1], 0, 10);
  assert.equal(loads.length, before, 'recent windows are still held');
  read(files[0], 0, 10);
  assert.equal(loads.length, before + 1);
});

test('passes on a read error and forgets files on request', () => {
  const { reader, loads, read } = setup();
  const file = { id: 1, size: 100 };
  read(file, 0, 50);
  read(file, 10, 20);
  assert.equal(loads.length, 1);
  reader.clear();
  read(file, 10, 20);
  assert.equal(loads.length, 2);
  file.broken = true;
  assert.throws(() => read(file, 60, 10), { name: 'NotReadableError' });
  file.broken = false;
  read(file, 60, 10);
});
