// Serves the app's own pages and assets from a cache, so repeat visits open at
// once, even without a connection. The build writes this file to dist/sw.js
// with two constants above it: FILES maps each path to its integrity hash, and
// VERSION changes whenever one of those files or this code does.
const BASE = new URL('./', self.location.href);
// Other projects can share this origin. Every name starts with the app's path.
const PREFIX = `subwasm:${BASE.pathname}:`;
const CACHE = PREFIX + VERSION;

const ownCaches = async () => (await caches.keys()).filter((name) => name.startsWith(PREFIX));

// All or nothing. A file that is missing or belongs to another deploy fails its
// integrity check, the previous version stays, and the next visit tries again.
async function install() {
  await caches.delete(CACHE);
  const cache = await caches.open(CACHE);
  try {
    await cache.addAll(Object.entries(FILES).map(([path, integrity]) => new Request(new URL(path, BASE), {
      integrity,
      // Names in assets/ change with their content, so any copy will do.
      cache: path.startsWith('assets/') ? 'default' : 'no-cache',
    })));
  } catch (error) {
    await caches.delete(CACHE);
    throw error;
  }
  // Take over without waiting for every tab to close. Tabs that are already
  // open keep working because their version's cache is kept.
  await self.skipWaiting();
}

async function find(path) {
  const match = (cacheName) => caches.match(new URL(path, BASE), { cacheName, ignoreVary: true });
  const current = await match(CACHE);
  if (current || !path.startsWith('assets/')) return current;
  // A tab opened before the last deploy is asking for one of its own files.
  for (const name of await ownCaches()) {
    const older = await match(name);
    if (older) return older;
  }
}

// Older versions are only needed by tabs that are still open.
async function removeOldVersions() {
  const names = await ownCaches();
  const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (tabs.some(({ url }) => url.startsWith(BASE.href))) return;
  if (self.registration.installing || self.registration.waiting) return;
  await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
}

self.addEventListener('install', (event) => event.waitUntil(install()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  // Leave everything else to the browser: other origins, the sample video, and
  // byte ranges, which Safari needs answered with a real 206 response.
  if (request.method !== 'GET' || request.headers.has('range')) return;
  if (url.origin !== BASE.origin || !url.pathname.startsWith(BASE.pathname)) return;
  if (request.mode === 'navigate') event.waitUntil(removeOldVersions().catch(() => {}));
  const path = url.pathname.slice(BASE.pathname.length).replace(/^index\.html$/, '');
  if (!Object.hasOwn(FILES, path) && !path.startsWith('assets/')) return;
  event.respondWith(find(path).catch(() => {}).then((response) => response || fetch(request)));
});
