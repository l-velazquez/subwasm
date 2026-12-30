// Published as dist/sw.js in place of service-worker.js to remove the worker
// from browsers that already have it. Deleting sw.js would not do that: the
// installed worker would keep serving its cached version.
const PREFIX = `subwasm:${new URL('./', self.location.href).pathname}:`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  const names = (await caches.keys()).filter((name) => name.startsWith(PREFIX));
  await Promise.all(names.map((name) => caches.delete(name)));
  await self.registration.unregister();
})()));
