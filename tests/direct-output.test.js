import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectAccess } from '../src/direct-output.js';
import { FAILURE, SAVED } from '../src/engine-protocol.js';

// A destination that saves one queued chunk each time FFmpeg has to wait.
function setup() {
  const progress = [0, 0];
  const queue = [];
  let file = new Uint8Array();
  const target = {
    progress, queue, most: 0, closed: false,
    get file() { return file; },
    save() {
      const { position, data } = queue.shift();
      const next = new Uint8Array(Math.max(file.length, position + data.length));
      next.set(file); next.set(data, position);
      file = next;
      progress[SAVED] += 1;
    },
  };
  target.access = createDirectAccess({
    control: { read(view) { view.set(progress); }, close() { target.closed = true; } },
    send(message) { queue.push(message); target.most = Math.max(target.most, queue.length); },
    sleep: () => target.save(),
    async finish() { while (queue.length) target.save(); },
  });
  return target;
}
function write(access, data, at) { for (let done = 0; done < data.length;) done += access.write(data.subarray(done), { at: at + done }); }

test('saves writes in order, including later corrections, without queuing the whole file', async () => {
  const target = setup();
  const movie = Uint8Array.from({ length: 50 * 1024 * 1024 }, (_, index) => index % 251);
  target.access.truncate(0);
  for (let at = 0; at < movie.length; at += 1_000_003) write(target.access, movie.subarray(at, at + 1_000_003), at);
  write(target.access, Uint8Array.of(9, 9, 9), 4);
  movie.set([9, 9, 9], 4);
  target.access.flush();
  await target.access.close();
  assert.ok(Buffer.from(target.file).equals(Buffer.from(movie)));
  assert.ok(target.most <= 8, `${target.most} chunks were waiting`);
  assert.ok(target.closed);
});

test('stops FFmpeg when the destination fails, and says why', () => {
  for (const [code, name] of [[1, 'QuotaExceededError'], [2, 'DestinationError']]) {
    const target = setup();
    write(target.access, new Uint8Array(100), 0);
    target.progress[FAILURE] = code;
    assert.throws(() => target.access.flush(), { name });
  }
});
