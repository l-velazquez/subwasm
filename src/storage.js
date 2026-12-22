// Finished videos live in the browser's private storage, one directory per tab.
// Each tab holds a lock for its directory. A directory whose lock is free was
// left behind by a crash or an interrupted close, and is safe to remove.
const ROOT = 'subtitle-forge';
const lockName = (id) => `subwasm-session-${id}`;

// A browser may still be copying a download from a tab that just closed.
export const DOWNLOAD_GRACE = 10 * 60_000;

function holdLock(locks, name) {
  return new Promise((resolve, reject) => {
    locks.request(name, () => { resolve(); return new Promise(() => {}); }).catch(reject);
  });
}

export async function openSession(storage, locks) {
  const id = crypto.randomUUID();
  const root = await (await storage.getDirectory()).getDirectoryHandle(ROOT, { create: true });
  // Lock first, so another tab can never see this directory as abandoned.
  await holdLock(locks, lockName(id));
  const directory = await root.getDirectoryHandle(id, { create: true });
  return { id, root, directory };
}

async function lastModified(directory) {
  let newest = 0;
  for await (const [, handle] of directory.entries()) {
    if (handle.kind === 'file') newest = Math.max(newest, (await handle.getFile()).lastModified);
  }
  return newest;
}

// Returns true when something recent was left alone and is worth another look.
export async function removeAbandoned({ id, root }, locks, now = Date.now()) {
  let recent = false;
  const names = [];
  for await (const [name] of root.entries()) if (name !== id) names.push(name);
  for (const name of names) {
    try {
      await locks.request(lockName(name), { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        if (now - await lastModified(await root.getDirectoryHandle(name)) < DOWNLOAD_GRACE) { recent = true; return; }
        await root.removeEntry(name, { recursive: true });
      });
    } catch { /* Another tab removed it, or it is still being released. */ }
  }
  return recent;
}

// A terminated worker releases its file a moment later, so retry briefly.
export async function removeFile(directory, name) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { await directory.removeEntry(name); return true; }
    catch (error) {
      if (error.name === 'NotFoundError') return true;
      await new Promise((resolve) => { setTimeout(resolve, 100 * 2 ** attempt); });
    }
  }
  return false;
}
