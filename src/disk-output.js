// WASI error numbers, as understood by FFmpeg's C library.
const EINVAL = 28;
const EIO = 29;
const ENOSPC = 51;

// FFmpeg writes at most 256 KB at a time. Collect neighboring writes first.
export const WRITE_BUFFER = 1024 * 1024;

// Chromium can return a negative file error as an unsigned count instead of
// throwing. This is its "no space" error, -8.
const NO_SPACE_COUNT = 2 ** 32 - 8;

// FFmpeg normally writes its result to an in-memory file, which cannot be
// handed to the page above about 2 GB. Back that one file with a synchronous
// OPFS handle instead, so finished chunks go straight to disk.
// `onWrite` receives the total number of bytes written, including rewrites.
export function attachDiskOutput(FS, path, access, onWrite = () => {}) {
  const pending = new Uint8Array(WRITE_BUFFER);
  let pendingAt = 0;
  let pendingLength = 0;
  let size = 0;
  let total = 0;

  function store(bytes, position) {
    let written = 0;
    while (written < bytes.length) {
      const wanted = bytes.length - written;
      const count = access.write(bytes.subarray(written), { at: position + written });
      if (count === 0 || count === NO_SPACE_COUNT) throw new DOMException('The disk did not accept more data.', 'QuotaExceededError');
      if (!(count > 0 && count <= wanted)) throw new DOMException(`Saving ${wanted} bytes returned ${count}.`, 'DiskWriteError');
      written += count;
    }
  }

  function flushPending() {
    const length = pendingLength;
    pendingLength = 0;
    if (length) store(pending.subarray(0, length), pendingAt);
  }

  // A buffered write can fail after FFmpeg was told it succeeded. The file then
  // has a gap, so the first error is kept and every later operation fails too.
  function keepError(operation) {
    if (output.error) throw output.error;
    try { return operation(); }
    catch (error) { output.error = error; throw error; }
  }

  // Emscripten only passes ErrnoError back to FFmpeg. The page gets the original
  // from flush() or close(), so it can explain a full disk.
  function attempt(operation) {
    try { return keepError(operation); }
    catch (error) { throw new FS.ErrnoError(error.name === 'QuotaExceededError' ? ENOSPC : EIO); }
  }

  const output = {
    error: null,
    flush() { keepError(flushPending); },
    // Saving straight to a chosen file closes asynchronously, so wait for it.
    close() {
      try { keepError(() => { flushPending(); access.flush(); }); }
      catch (error) { void Promise.resolve(access.close()).catch(() => {}); throw error; }
      return access.close();
    },
  };

  access.truncate(0);
  FS.writeFile(path, '');
  const { node } = FS.lookupPath(path);
  const memoryOps = node.node_ops;
  node.node_ops = {
    ...memoryOps,
    getattr: (target) => ({ ...memoryOps.getattr(target), size }),
    setattr(target, attributes) {
      const { size: nextSize, ...rest } = attributes;
      memoryOps.setattr(target, rest);
      if (nextSize !== undefined) attempt(() => { flushPending(); access.truncate(nextSize); size = nextSize; });
    },
  };
  node.stream_ops = {
    ...node.stream_ops,
    read: (stream, buffer, offset, length, position) => attempt(() => {
      // Moving an MP4 index to the front reads ahead of what it writes, so only
      // flush when the read needs buffered bytes.
      if (position < pendingAt + pendingLength && position + length > pendingAt) flushPending();
      const count = access.read(buffer.subarray(offset, offset + length), { at: position });
      if (!(count >= 0 && count <= length)) throw new DOMException(`Reading ${length} bytes back returned ${count}.`, 'DiskReadError');
      return count;
    }),
    write: (stream, buffer, offset, length, position) => attempt(() => {
      const bytes = buffer.subarray(offset, offset + length);
      if (position !== pendingAt + pendingLength || pendingLength + length > WRITE_BUFFER) flushPending();
      // Leaving a gap would make the file on disk shorter than reads expect.
      if (length >= WRITE_BUFFER || position > size) store(bytes, position);
      else {
        if (!pendingLength) pendingAt = position;
        pending.set(bytes, pendingLength);
        pendingLength += length;
      }
      size = Math.max(size, position + length);
      total += length;
      onWrite(total);
      return length;
    }),
    // Lets FFmpeg see a failed write when it closes the file.
    close: () => attempt(flushPending),
    llseek(stream, offset, whence) {
      const position = offset + (whence === 1 ? stream.position : whence === 2 ? size : 0);
      if (position < 0) throw new FS.ErrnoError(EINVAL);
      return position;
    },
  };
  return output;
}
