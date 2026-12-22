import test from 'node:test';
import assert from 'node:assert/strict';
import { DOWNLOAD_GRACE, openSession, removeAbandoned, removeFile } from '../src/storage.js';

function notFound() { return new DOMException('Missing', 'NotFoundError'); }
function directory(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    kind: 'directory', map,
    entries: async function* () { yield* [...map]; },
    async getDirectoryHandle(name, { create } = {}) {
      if (!map.has(name)) { if (!create) throw notFound(); map.set(name, directory()); }
      return map.get(name);
    },
    async removeEntry(name) { if (!map.delete(name)) throw notFound(); },
  };
}
const file = (lastModified) => ({ kind: 'file', getFile: async () => ({ lastModified }) });
function lockManager() {
  const held = new Set();
  return {
    held,
    async request(name, options, callback = options) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({ name }); } finally { held.delete(name); }
    },
  };
}

test('clears crashed sessions but keeps this tab, other open tabs, and recent downloads', async () => {
  const now = 1_000_000_000;
  const storageRoot = directory();
  const storage = { getDirectory: async () => storageRoot };
  const locks = lockManager();
  const mine = await openSession(storage, locks);
  const other = await openSession(storage, locks);
  mine.root.map.set('crashed', directory({ 'video-1.mkv': file(now - DOWNLOAD_GRACE - 1) }));
  mine.root.map.set('empty', directory());
  mine.root.map.set('downloading', directory({ output: file(now - 1000) }));
  assert.equal(await removeAbandoned(mine, locks, now), true);
  assert.deepEqual([...mine.root.map.keys()].sort(), [mine.id, other.id, 'downloading'].sort());
  assert.equal(await removeAbandoned(mine, locks, now + DOWNLOAD_GRACE), false);
  assert.ok(!mine.root.map.has('downloading'));
});

test('waits for a cancelled worker to release its file', async () => {
  let calls = 0;
  const removed = await removeFile({ async removeEntry() { calls += 1; if (calls < 3) throw new DOMException('Locked', 'NoModificationAllowedError'); } }, 'output');
  assert.equal(removed, true);
  assert.equal(calls, 3);
  assert.equal(await removeFile(directory(), 'already-gone'), true);
});
