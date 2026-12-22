import test from 'node:test';
import assert from 'node:assert/strict';
import { attachDiskOutput } from '../src/disk-output.js';

class ErrnoError extends Error { constructor(errno) { super(`errno ${errno}`); this.errno = errno; } }
function fakeFS() {
  const node = { node_ops: { getattr: () => ({ mode: 1, size: 0 }), setattr() {} }, stream_ops: {} };
  return { node, ErrnoError, writeFile() {}, lookupPath: () => ({ node }) };
}
// Accepts at most `most` bytes per call and `room` bytes in total.
function fakeAccess({ most = Infinity, room = Infinity } = {}) {
  let data = new Uint8Array();
  return {
    get data() { return data; }, closed: false,
    truncate(size) { const next = new Uint8Array(size); next.set(data.subarray(0, size)); data = next; },
    write(chunk, { at }) {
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

test('reports a full disk to FFmpeg and keeps the reason for the page', () => {
  const FS = fakeFS();
  const output = attachDiskOutput(FS, '/output.mkv', fakeAccess({ room: 3 }));
  assert.throws(() => FS.node.stream_ops.write({}, bytes(1, 2, 3, 4), 0, 4, 0), { errno: 51 });
  assert.equal(output.error.name, 'QuotaExceededError');
});
