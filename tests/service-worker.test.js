import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'vite';
import { serviceWorker } from '../vite.config.js';

const ORIGIN = 'https://example.com';
const root = new URL('../', import.meta.url);
const source = await readFile(new URL('src/service-worker.js', root), 'utf8');
const retired = await readFile(new URL('src/service-worker-retired.js', root), 'utf8');

// Just enough of the browser to run the worker: a cache shared by versions, and
// a server whose files a test can change.
function browser() {
  const stores = new Map();
  const server = new Map();
  const tabs = [];
  const fetched = [];
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async addAll(requests) {
          const found = requests.map(({ url, integrity }) => [url, server.get(url), integrity]);
          for (const [url, body, integrity] of found) if (body === undefined || body !== integrity) throw new TypeError(url);
          for (const [url, body] of found) store.set(url, body);
        },
      };
    },
    match: async (url, { cacheName }) => stores.get(cacheName)?.get(String(url)),
  };
  function start(code) {
    const listeners = {};
    const self = {
      location: new URL(`${ORIGIN}/app/sw.js`),
      registration: { async unregister() { self.unregistered = true; } },
      clients: { matchAll: async () => tabs.map((url) => ({ url })), claim: async () => {} },
      skipWaiting: async () => { self.skipped = true; },
      addEventListener: (type, listener) => { listeners[type] = listener; },
    };
    vm.runInNewContext(code, {
      self, caches, URL, TypeError, crypto: webcrypto,
      Request: class { constructor(url, options) { Object.assign(this, options, { url: String(url) }); } },
      fetch: async ({ url }) => { fetched.push(url); return `network ${url}`; },
    });
    async function dispatch(type, fields = {}) {
      const work = [];
      let response;
      listeners[type]({ ...fields, waitUntil: (promise) => work.push(promise), respondWith: (promise) => { response = promise; } });
      const answer = await response;
      await Promise.all(work);
      return answer;
    }
    const get = (path, { mode = 'no-cors', method = 'GET', headers = {} } = {}) => dispatch('fetch', { request: { url: new URL(path, `${ORIGIN}/app/`).href, mode, method, headers: new Headers(headers) } });
    return { self, dispatch, get, open: (path = '') => get(path, { mode: 'navigate' }) };
  }
  // In these tests a file's body doubles as its integrity hash.
  function deploy(version, files) {
    for (const [path, body] of Object.entries(files)) server.set(new URL(path, `${ORIGIN}/app/`).href, body);
    return start(`const VERSION = '${version}'; const FILES = ${JSON.stringify(files)};\n${source}`);
  }
  return { stores, server, tabs, fetched, start, deploy };
}

const V1 = { '': 'page 1', 'favicon.svg': 'icon 1', 'assets/engine-1.js': 'engine 1' };
const V2 = { '': 'page 2', 'favicon.svg': 'icon 2', 'assets/engine-2.js': 'engine 2' };

test('serves its own files from the cache and leaves everything else alone', async () => {
  const { deploy, fetched } = browser();
  const worker = deploy('1', V1);
  await worker.dispatch('install');
  assert.ok(worker.self.skipped);
  assert.equal(await worker.open(), 'page 1');
  assert.equal(await worker.open('?utm_source=x'), 'page 1');
  assert.equal(await worker.open('index.html'), 'page 1');
  assert.equal(await worker.get('favicon.svg'), 'icon 1');
  assert.deepEqual(fetched, []);
  for (const path of ['demo/sunset.mp4', 'https://cdn.jsdelivr.net/npm/core.js', `${ORIGIN}/other/`, 'constructor']) assert.equal(await worker.get(path), undefined, path);
  assert.equal(await worker.get('favicon.svg', { headers: { range: 'bytes=0-1' } }), undefined);
  assert.equal(await worker.get('', { method: 'POST' }), undefined);
});

test('an open tab keeps its own files after a deploy, until it closes', async () => {
  const { deploy, stores, tabs } = browser();
  await deploy('1', V1).dispatch('install');
  stores.set('other-project', new Map()).set('subwasm:/:1', new Map());
  tabs.push(`${ORIGIN}/app/`);
  const worker = deploy('2', V2);
  await worker.dispatch('install');
  assert.equal(await worker.open(), 'page 2');
  assert.equal(await worker.get('favicon.svg'), 'icon 2');
  assert.equal(await worker.get('assets/engine-1.js'), 'engine 1');
  tabs[0] = `${ORIGIN}/other/`;
  assert.equal(await worker.open(), 'page 2');
  assert.deepEqual([...stores.keys()].sort(), ['other-project', 'subwasm:/:1', 'subwasm:/app/:2']);
});

test('does not remove a version that is being installed', async () => {
  const { deploy, stores } = browser();
  const worker = deploy('1', V1);
  await worker.dispatch('install');
  stores.set('subwasm:/app/:2', new Map());
  worker.self.registration.installing = {};
  await worker.open();
  assert.ok(stores.has('subwasm:/app/:2'));
});

test('an incomplete or mixed deploy is not installed', async () => {
  const { deploy, server, stores } = browser();
  const old = deploy('1', V1);
  await old.dispatch('install');
  const worker = deploy('2', V2);
  server.set(`${ORIGIN}/app/`, 'page 1');
  await assert.rejects(worker.dispatch('install'));
  assert.ok(!worker.self.skipped);
  assert.deepEqual([...stores.keys()], ['subwasm:/app/:1']);
  assert.equal(await old.open(), 'page 1');
});

test('falls back to the network when the cache is gone', async () => {
  const { deploy, stores } = browser();
  const worker = deploy('1', V1);
  await worker.dispatch('install');
  stores.clear();
  assert.equal(await worker.open(), `network ${ORIGIN}/app/`);
});

test('the retired worker removes only this app’s caches and itself', async () => {
  const { deploy, stores, start } = browser();
  await deploy('1', V1).dispatch('install');
  stores.set('other-project', new Map());
  const worker = start(retired);
  await worker.dispatch('activate');
  assert.deepEqual([...stores.keys()], ['other-project']);
  assert.ok(worker.self.unregistered);
});

test('the build lists every file a repeat visit needs, with its hash', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'subwasm-build-'));
  t.after(() => rm(outDir, { recursive: true }));
  await build({ root: fileURLToPath(root), base: '/', logLevel: 'silent', build: { outDir, emptyOutDir: true } });
  const code = await readFile(join(outDir, 'sw.js'), 'utf8');
  const files = vm.runInNewContext(`${code.slice(0, code.indexOf('\n\n'))}\nFILES`);
  for (const [path, integrity] of Object.entries(files)) {
    const data = await readFile(join(outDir, path || 'index.html'));
    assert.equal(integrity, `sha256-${createHash('sha256').update(data).digest('base64')}`, path);
  }
  for (const page of ['', 'privacy.html', 'add-srt-to-mkv.html']) {
    const html = await readFile(join(outDir, page || 'index.html'), 'utf8');
    const local = [...html.matchAll(/<(?:link|script|img|video)\b[^>]*?(?:href|src|poster)="\/([^"]+)"/g)].map((match) => match[1]);
    assert.ok(local.length > 3);
    for (const path of local) assert.ok(path in files, `${page} needs ${path}`);
  }
  assert.ok(Object.keys(files).some((path) => path.startsWith('assets/engine-worker-')));
  assert.ok(!Object.keys(files).some((path) => /\.(mp4|ttf)$|sw\.js/.test(path)));
});

test('retiring the worker publishes the one that removes it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'subwasm-retire-'));
  t.after(() => rm(dir, { recursive: true }));
  await serviceWorker({ retire: true }).writeBundle({ dir });
  assert.equal(await readFile(join(dir, 'sw.js'), 'utf8'), retired);
});
