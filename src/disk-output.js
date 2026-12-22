// WASI error numbers, as understood by FFmpeg's C library.
const EINVAL = 28;
const EIO = 29;
const ENOSPC = 51;

// FFmpeg normally writes its result to an in-memory file, which cannot be
// handed to the page above about 2 GB. Back that one file with a synchronous
// OPFS handle instead, so finished chunks go straight to disk.
export function attachDiskOutput(FS, path, access) {
  const output = {
    error: null,
    close() { try { access.flush(); } finally { access.close(); } },
  };
  let size = 0;

  // Emscripten only passes ErrnoError back to FFmpeg. Keep the original so the
  // page can explain a full disk rather than report a generic failure.
  function attempt(operation) {
    try { return operation(); }
    catch (error) {
      output.error ??= error;
      throw new FS.ErrnoError(error.name === 'QuotaExceededError' ? ENOSPC : EIO);
    }
  }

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
      if (nextSize !== undefined) attempt(() => { access.truncate(nextSize); size = nextSize; });
    },
  };
  node.stream_ops = {
    ...node.stream_ops,
    read: (stream, buffer, offset, length, position) => attempt(() => access.read(buffer.subarray(offset, offset + length), { at: position })),
    write: (stream, buffer, offset, length, position) => attempt(() => {
      let written = 0;
      while (written < length) {
        const count = access.write(buffer.subarray(offset + written, offset + length), { at: position + written });
        if (!count) throw new DOMException('The disk did not accept more data.', 'QuotaExceededError');
        written += count;
      }
      size = Math.max(size, position + written);
      return written;
    }),
    llseek(stream, offset, whence) {
      const position = offset + (whence === 1 ? stream.position : whence === 2 ? size : 0);
      if (position < 0) throw new FS.ErrnoError(EINVAL);
      return position;
    },
  };
  return output;
}
