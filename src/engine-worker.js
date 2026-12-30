// Speaks the @ffmpeg/ffmpeg 0.12 worker protocol, so the package's FFmpeg class
// can drive it. It differs from the packaged worker in four ways: source files
// are read ahead, an output file can be mounted on disk, progress counts the
// bytes written to it, and a reply that cannot be sent is reported as an error instead of leaving the page waiting forever.
import { attachDiskOutput } from './disk-output.js';
import { openDirectOutput } from './direct-output.js';
import { DIRECT_OUTPUT, DISK_OUTPUT } from './engine-protocol.js';
import { readAhead } from './source-reader.js';

let core;
let sources;
const outputs = new Map();

function reportWrites() {
  let reported = 0;
  return (written) => {
    const now = performance.now();
    if (now - reported < 250) return;
    reported = now;
    self.postMessage({ type: 'PROGRESS', data: { written } });
  };
}

async function openDisk({ handle, size }) {
  const access = await handle.createSyncAccessHandle();
  // navigator.storage.estimate() can report far less than the real limit, so
  // ask for the space instead. This throws QuotaExceededError if it is refused.
  try { access.truncate(size); access.truncate(0); }
  catch (error) { access.close(); throw error; }
  return access;
}

function run(command, { args, timeout = -1 }) {
  core.setTimeout(timeout);
  core[command](...args);
  const code = core.ret;
  core.reset();
  for (const output of outputs.values()) output.flush();
  return code;
}

const handlers = {
  async LOAD({ coreURL, wasmURL, workerURL = '' }) {
    const { default: createCore } = await import(/* @vite-ignore */ coreURL);
    // The core reads its asset URLs from this fragment.
    core = await createCore({ mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL, workerURL }))}` });
    const { WORKERFS } = core.FS.filesystems;
    if (WORKERFS) sources = readAhead(WORKERFS);
    core.setLogger((data) => self.postMessage({ type: 'LOG', data }));
    core.setProgress((data) => self.postMessage({ type: 'PROGRESS', data }));
    return true;
  },
  EXEC: (data) => run('exec', data),
  FFPROBE: (data) => run('ffprobe', data),
  WRITE_FILE({ path, data }) { core.FS.writeFile(path, data); return true; },
  READ_FILE: ({ path, encoding }) => core.FS.readFile(path, { encoding }),
  DELETE_FILE({ path }) { core.FS.unlink(path); return true; },
  CREATE_DIR({ path }) { core.FS.mkdir(path); return true; },
  async MOUNT({ fsType, options, mountPoint }) {
    if (fsType === DISK_OUTPUT || fsType === DIRECT_OUTPUT) {
      const access = await (fsType === DIRECT_OUTPUT ? openDirectOutput : openDisk)(options);
      try { outputs.set(mountPoint, attachDiskOutput(core.FS, mountPoint, access, reportWrites())); }
      catch (error) { void access.close(); throw error; }
      return true;
    }
    const filesystem = core.FS.filesystems[fsType];
    if (!filesystem) return false;
    core.FS.mount(filesystem, options, mountPoint);
    return true;
  },
  async UNMOUNT({ mountPoint }) {
    const output = outputs.get(mountPoint);
    if (!output) { core.FS.unmount(mountPoint); sources?.clear(); return true; }
    outputs.delete(mountPoint);
    core.FS.unlink(mountPoint);
    await output.close();
    return true;
  },
};

self.onmessage = async ({ data: { id, type, data: request } }) => {
  try {
    if (type !== 'LOAD' && !core) throw new Error('FFmpeg is not loaded.');
    if (!handlers[type]) throw new Error(`Unknown engine request: ${type}`);
    const data = await handlers[type](request);
    self.postMessage({ id, type, data }, data instanceof Uint8Array ? [data.buffer] : []);
  } catch (error) {
    self.postMessage({ id, type: 'ERROR', data: String(error) });
  }
};
