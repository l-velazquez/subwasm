import test from 'node:test';
import assert from 'node:assert/strict';
import { attachDiskOutput, WRITE_BUFFER } from '../src/disk-output.js';

class ErrnoError extends Error { constructor(errno) { super(`errno ${errno}`); this.errno = errno; } }
function fakeFS() {
  const node = { node_ops: { getattr: () => ({ mode: 1, size: 0 }), setattr() {} }, stream_ops: {} };
  return { node, ErrnoError, writeFile() {}, lookupPath: () => ({ node }) };
}
// Accepts at most `most` bytes per call and `room` bytes in total. With `count`,
// writes report that number instead of throwing or storing anything.
function fakeAccess({ most = Infinity, room = Infinity, count: reported } = {}) {
  let data = new Uint8Array();
  return {
    get data() { return data; }, closed: false, writes: [],
    truncate(size) { const next = new Uint8Array(size); next.set(data.subarray(0, size)); data = next; },
    write(chunk, { at }) {
      this.writes.push([at, chunk.length]);
      if (reported !== undefined) return reported;
      const count = Math.min(chunk.length, most);
      if (at + count > room) throw new DOMException('Full', 'QuotaExceededError');
      if (at + count > data.length) this.truncate(at + count);
      data.set(chunk.subarray(0, count), at);
      return count;
    },
    read(target, { at }) { const part = data.subarray(at, at + target.length); target.set(part); return part.length; },
    flush() {}, close() { this.closed = true; },
  };
}
const bytes = (...values) => Uint8Array.from(values);

test('writes, seeks back, rewrites, and reads like a regular file', () => {
  const FS = fakeFS();
  const access = fakeAccess({ most: 2 });
  const output = attachDiskOutput(FS, '/output.mkv', access);
  const { stream_ops: stream, node_ops: ops } = FS.node;
  assert.equal(stream.write({}, bytes(9, 1, 2, 3, 4, 5, 9), 1, 5, 0), 5, 'partial writes are completed');
  stream.write({}, bytes(7), 0, 1, 1);
  output.flush();
  assert.deepEqual([...access.data], [1, 7, 3, 4, 5]);
  assert.equal(ops.getattr(FS.node).size, 5);
  assert.equal(stream.llseek({ position: 2 }, -1, 1), 1);
  assert.equal(stream.llseek({ position: 0 }, -2, 2), 3);
  assert.throws(() => stream.llseek({ position: 0 }, -1, 0), { errno: 28 });
  const target = new Uint8Array(4);
  assert.equal(stream.read({}, target, 1, 3, 3), 2);
  assert.deepEqual([...target], [0, 4, 5, 0]);
  ops.setattr(FS.node, { size: 0 });
  assert.equal(ops.getattr(FS.node).size, 0);
  output.close();
  assert.ok(access.closed);
});

test('collects neighboring writes and stores them in order', () => {
  const FS = fakeFS();
  const access = fakeAccess();
  const output = attachDiskOutput(FS, '/output.mkv', access);
  const { stream_ops: stream, node_ops: ops } = FS.node;
  const chunk = new Uint8Array(WRITE_BUFFER / 4).fill(1);
  for (let index = 0; index < 5; index += 1) stream.write({}, chunk, 0, chunk.length, index * chunk.length);
  assert.deepEqual(access.writes, [[0, WRITE_BUFFER]], 'one large write, and the fifth chunk is still held');
  assert.equal(ops.getattr(FS.node).size, 5 * chunk.length, 'the size includes held bytes');
  assert.equal(stream.llseek({ position: 0 }, 0, 2), 5 * chunk.length);

  // A header rewritten at the end must land after the data it replaces.
  stream.write({}, bytes(9, 9), 0, 2, 1);
  stream.close({});
  assert.deepEqual([...access.data.subarray(0, 4)], [1, 9, 9, 1]);
  assert.equal(access.data.length, 5 * chunk.length);

  const large = new Uint8Array(WRITE_BUFFER + 1).fill(3);
  stream.write({}, large, 0, large.length, 0);
  assert.deepEqual(access.writes.at(-1), [0, large.length], 'large writes skip the buffer');
  output.close();
  assert.equal(access.data.length, large.length > 5 * chunk.length ? large.length : 5 * chunk.length);
});

test('truncates held bytes and closes with everything stored', () => {
  const FS = fakeFS();
  const access = fakeAccess();
  const output = attachDiskOutput(FS, '/output.mkv', access);
  FS.node.stream_ops.write({}, bytes(1, 2, 3, 4), 0, 4, 0);
  FS.node.node_ops.setattr(FS.node, { size: 2 });
  FS.node.stream_ops.write({}, bytes(5), 0, 1, 2);
  FS.node.stream_ops.write({}, bytes(6), 0, 1, 5);
  output.close();
  assert.deepEqual([...access.data], [1, 2, 5, 0, 0, 6]);
});

test('behaves like a plain file for any mix of operations', () => {
  let seed = 1;
  const random = (limit) => { seed = (seed * 48271) % 2147483647; return seed % limit; };
  const FS = fakeFS();
  const access = fakeAccess({ most: 300_000 });
  const output = attachDiskOutput(FS, '/output.mp4', access);
  const { stream_ops: stream, node_ops: ops } = FS.node;
  let plain = new Uint8Array();
  let position = 0;
  for (let step = 0; step < 400; step += 1) {
    const action = random(12);
    if (action === 0) position = random(plain.length + 5000);
    else if (action === 1) {
      const next = new Uint8Array(random(plain.length + 1000));
      next.set(plain.subarray(0, next.length));
      plain = next;
      ops.setattr(FS.node, { size: next.length });
    } else if (action < 5) {
      const at = random(plain.length + 10);
      const target = new Uint8Array(random(200_000));
      const count = stream.read({}, target, 0, target.length, at);
      assert.ok(Buffer.from(plain.subarray(at, at + target.length)).equals(target.subarray(0, count)), `read at step ${step}`);
    } else {
      const chunk = new Uint8Array(random(random(8) ? 200_000 : 2 * WRITE_BUFFER)).fill(step);
      if (!chunk.length) continue;
      if (position + chunk.length > plain.length) { const next = new Uint8Array(position + chunk.length); next.set(plain); plain = next; }
      plain.set(chunk, position);
      stream.write({}, chunk, 0, chunk.length, position);
      position += chunk.length;
    }
    assert.equal(ops.getattr(FS.node).size, plain.length);
  }
  output.close();
  assert.ok(Buffer.from(plain).equals(access.data));
});

test('reports a full disk to FFmpeg and keeps the reason for the page', () => {
  const FS = fakeFS();
  const access = fakeAccess({ room: 3 });
  const output = attachDiskOutput(FS, '/output.mkv', access);
  const { stream_ops: stream } = FS.node;
  assert.equal(stream.write({}, bytes(1, 2, 3, 4), 0, 4, 0), 4, 'held, so nothing has failed yet');
  assert.throws(() => stream.close({}), { errno: 51 });
  assert.equal(output.error.name, 'QuotaExceededError');
  // Later work would leave a gap, so nothing may succeed after a lost write.
  assert.throws(() => stream.write({}, bytes(1), 0, 1, 0), { errno: 51 });
  assert.throws(() => output.flush(), { name: 'QuotaExceededError' });
  assert.throws(() => output.close(), { name: 'QuotaExceededError' });
  assert.ok(access.closed, 'the file is released even so');
});

test('reports a write that only fails when the file is closed', () => {
  const FS = fakeFS();
  const access = fakeAccess({ room: 3 });
  const output = attachDiskOutput(FS, '/output.mkv', access);
  FS.node.stream_ops.write({}, bytes(1, 2, 3, 4), 0, 4, 0);
  assert.throws(() => output.close(), { name: 'QuotaExceededError' });
  assert.ok(access.closed);
});

// Chromium has returned 4294967288, which is -8 (no space) read as unsigned.
for (const [count, name, errno] of [[4294967288, 'QuotaExceededError', 51], [0, 'QuotaExceededError', 51], [4294967291, 'DiskWriteError', 29], [-1, 'DiskWriteError', 29], [5, 'DiskWriteError', 29], [NaN, 'DiskWriteError', 29]]) {
  test(`treats a write of 4 bytes that reports ${count} as a failure`, () => {
    const FS = fakeFS();
    const output = attachDiskOutput(FS, '/output.mp4', fakeAccess({ count }));
    FS.node.stream_ops.write({}, bytes(1, 2, 3, 4), 0, 4, 0);
    assert.throws(() => FS.node.stream_ops.close({}), { errno });
    assert.equal(output.error.name, name);
    assert.throws(() => output.flush(), { name });
  });
}
