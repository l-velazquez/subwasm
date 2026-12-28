import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = (name) => readFile(new URL(name, root), 'utf8');
const SITE = 'https://l-velazquez.com/subwasm/';
const urlOf = (name) => SITE + (name === 'index.html' ? '' : name);
const pages = (await readdir(root)).filter((name) => name.endsWith('.html')).sort();

test('every page is built and listed in the sitemap', async () => {
  const config = await read('vite.config.js');
  for (const name of pages) assert.ok(config.includes(`'${name}'`), `${name} is missing from vite.config.js`);
  const listed = [...(await read('public/sitemap.xml')).matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
  assert.deepEqual(listed.sort(), pages.map(urlOf).sort());
});

test('every page has its own title, description, and canonical URL', async () => {
  const seen = new Set();
  for (const name of pages) {
    const html = await read(name);
    const title = html.match(/<title>(.+?)<\/title>/)?.[1];
    const description = html.match(/<meta name="description" content="(.+?)"/)?.[1];
    assert.ok(title && description, `${name} needs a title and description`);
    assert.ok(!seen.has(title) && !seen.has(description), `${name} repeats another page`);
    seen.add(title).add(description);
    assert.ok(html.includes(`<link rel="canonical" href="${urlOf(name)}" />`), name);
    assert.ok(html.includes(`<meta property="og:url" content="${urlOf(name)}" />`), name);
    assert.equal(html.match(/<h1/g)?.length, 1, name);
  }
});

test('structured data is valid JSON', async () => {
  const json = (await read('index.html')).match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(json).url, SITE);
});
