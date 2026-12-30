import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const page = (name) => fileURLToPath(new URL(name, import.meta.url));

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

// GitHub Pages serves this project below /subwasm/. Keep local development at
// the site root while making the production asset URLs work at that path.
const base = process.env.VITE_BASE_PATH || (process.env.GITHUB_ACTIONS ? '/subwasm/' : '/');

// Set to true, and keep deploying, to remove the service worker from browsers.
const RETIRE_WORKER = false;

// Writes sw.js once everything else is in place, listing the files a repeat
// visit needs. Media, the caption font, and sharing images are left out.
export function serviceWorker({ retire = RETIRE_WORKER } = {}) {
  return {
    name: 'subwasm-service-worker',
    apply: 'build',
    async writeBundle({ dir }) {
      const source = await readFile(page(`src/service-worker${retire ? '-retired' : ''}.js`), 'utf8');
      if (retire) return writeFile(join(dir, 'sw.js'), source);
      const hash = (data, encoding) => createHash('sha256').update(data).digest(encoding);
      const names = (await readdir(dir, { recursive: true })).map((name) => name.replaceAll('\\', '/')).sort();
      const files = {};
      for (const name of names) {
        if (name === 'sw.js' || !(name === 'demo/sunset.webp' || /\.(html|js|css|svg|woff2)$/.test(name))) continue;
        // The start page is requested as the folder itself.
        files[name === 'index.html' ? '' : name] = `sha256-${hash(await readFile(join(dir, name)), 'base64')}`;
      }
      const list = JSON.stringify(files, null, 2);
      const version = hash(list + source, 'hex').slice(0, 12);
      return writeFile(join(dir, 'sw.js'), `const VERSION = '${version}';\nconst FILES = ${list};\n\n${source}`);
    },
  };
}

export default defineConfig({
  base,
  plugins: [serviceWorker()],
  // Keep FFmpeg's worker import visible to Vite instead of collapsing the
  // package into an optimized dependency whose relative worker URL is lost.
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg'] },
  build: { rollupOptions: { input: ['index.html', 'add-srt-to-mkv.html', 'privacy.html'].map(page) } },
  worker: { format: 'es' },
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
});
