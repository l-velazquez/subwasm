// FFmpeg mostly asks for 32 KB at a time, and every request to a File costs far
// more than the copy itself. Read ahead while a file is read in order. Each
// place being read keeps its own window, so files that are read side by side,
// or a movie whose audio is stored after its video, do not evict each other.
export const MAX_WINDOW = 1024 * 1024;
// Shared by all windows, however many files are open.
export const MAX_CACHED = 32 * MAX_WINDOW;
const GROWTH = 4;

export function createSourceReader(load) {
  let windows = []; // Most recently used first.
  let cached = 0;

  function drop(index) {
    cached -= windows[index].data.length;
    windows.splice(index, 1);
  }

  function windowAt(file, position, wanted) {
    let index = windows.findIndex((entry) => entry.file === file && position >= entry.start && position < entry.end);
    if (index > 0) windows.unshift(...windows.splice(index, 1));
    if (index >= 0) return windows[0];
    // A jump gets only what was asked for, as headers and indexes are small and
    // scattered. Carrying on from a window, or just past it, replaces that
    // window with a larger one.
    let length = wanted;
    index = windows.findIndex((entry) => entry.file === file && position >= entry.end && position <= entry.end + entry.data.length);
    if (index >= 0) {
      length = Math.max(wanted, Math.min(MAX_WINDOW, windows[index].data.length * GROWTH));
      drop(index);
    }
    const end = Math.min(file.size, position + length);
    while (windows.length && cached + end - position > MAX_CACHED) drop(windows.length - 1);
    const entry = { file, start: position, end, data: load(file, position, end) };
    windows.unshift(entry);
    cached += entry.data.length;
    return entry;
  }

  return {
    read(file, target, offset, length, position) {
      const end = Math.min(file.size, position + length);
      let done = position;
      while (done < end) {
        const { start, data } = windowAt(file, done, end - done);
        const part = data.subarray(done - start, end - start);
        target.set(part, offset + done - position);
        done += part.length;
      }
      return Math.max(0, end - position);
    },
    clear() { windows = []; cached = 0; },
  };
}

// Replaces how Emscripten's WORKERFS reads the files the user chose.
export function readAhead(filesystem) {
  const reader = new FileReaderSync();
  const source = createSourceReader((file, start, end) => new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end))));
  filesystem.stream_ops.read = (stream, buffer, offset, length, position) => source.read(stream.node.contents, buffer, offset, length, position);
  return source;
}
