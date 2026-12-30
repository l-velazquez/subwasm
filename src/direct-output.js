import { CONTROL_BYTES, FAILURE, FAILURES, SAVED } from './engine-protocol.js';

// Saves an export straight to a file the person picked. Those files can only be
// written asynchronously, while FFmpeg blocks its worker until each write is
// done. So a second worker does the saving, and the two share a small OPFS file
// that says how far it has got. A SharedArrayBuffer would be simpler, but it
// needs headers that GitHub Pages does not send.
const CHUNK = 4 * 1024 * 1024;
const MAX_PENDING = 8;

// Looks like a synchronous OPFS handle, so attachDiskOutput() can use either.
// `send` posts to the saving worker and `finish` waits for it to close the file.
export function createDirectAccess({ control, send, finish, sleep }) {
  const progress = new Float64Array(CONTROL_BYTES / 8);
  let buffer = null;
  let start = 0;
  let used = 0;
  let sent = 0;

  function check() {
    control.read(progress, { at: 0 });
    const failure = FAILURES[progress[FAILURE]];
    if (failure) throw new DOMException(failure[1], failure[0]);
  }

  function flush() {
    check();
    if (!used) return;
    // Wait for a slow drive here, or the whole movie would queue up in memory.
    while (sent - progress[SAVED] >= MAX_PENDING) { sleep(); check(); }
    const data = used === CHUNK ? buffer : buffer.slice(0, used);
    send({ position: start, data }, [data.buffer]);
    sent += 1;
    buffer = null;
    used = 0;
  }

  return {
    truncate(size) { if (size || sent || used) throw new DOMException('A saved file cannot be resized.', 'InvalidStateError'); },
    read() { throw new DOMException('A saved file cannot be read back.', 'InvalidStateError'); },
    write(chunk, { at }) {
      if (used && at !== start + used) flush();
      if (!used) { buffer ??= new Uint8Array(CHUNK); start = at; }
      const count = Math.min(chunk.length, CHUNK - used);
      buffer.set(chunk.subarray(0, count), used);
      used += count;
      if (used === CHUNK) flush();
      return count;
    },
    flush,
    async close() { try { await finish(); } finally { control.close(); } },
  };
}

// Blocks this worker for a moment. Browsers only expose SharedArrayBuffer on
// isolated pages, but shared WebAssembly memory is available on any page.
export function createSleep() {
  const cell = new Int32Array(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer);
  return () => { Atomics.wait(cell, 0, 0, 2); };
}

// Resolves with the access handle once the saving worker has opened the file.
export async function openDirectOutput({ destination, control }) {
  // Both workers hold the control file open, which needs this mode.
  const access = await control.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
  let worker;
  try {
    access.truncate(0);
    access.write(new Float64Array(CONTROL_BYTES / 8), { at: 0 });
    worker = new Worker(new URL('./save-worker.js', import.meta.url), { type: 'module' });
    const reply = () => new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => { if (data.error) reject(new DOMException(data.error.message, data.error.name)); else resolve(); };
      worker.onerror = () => reject(new Error('The file could not be saved.'));
    });
    const opened = reply();
    worker.postMessage({ destination, control });
    await opened;
    return createDirectAccess({
      control: access,
      sleep: createSleep(),
      send: (message, transfer) => worker.postMessage(message, transfer),
      async finish() {
        const closed = reply();
        worker.postMessage({ done: true });
        try { await closed; } finally { worker.terminate(); }
      },
    });
  } catch (error) {
    worker?.terminate();
    access.close();
    throw error;
  }
}
