// Let repeat visits open from a cache (see service-worker.js). It waits until
// the page has loaded so it never competes with it, and the page works the same
// where service workers are missing or blocked.
export function keepForOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const register = () => navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {});
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
