import { readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

const out = process.argv[2] || 'apps/web-next/out';
const write = (name, data) => writeFileSync(join(out, name), data);
for (const file of ['index.html', '404.html', 'sitemap.xml']) statSync(join(out, file));
const rules = JSON.parse(readFileSync('apps/web-next/hosting/custom-rules.json'));
const proxies = {};
const redirects = [];
const convert = path => path.replace(/<(\w+)>/g, ':$1');
for (const { source, target, status } of rules) {
  if (status === '404-200' && target === '/404.html') continue;
  // Pages resolves the exported .html files itself, including bank names.
  if (source === '/bank/<bank>' && target === '/bank/<bank>.html') continue;
  if (target.startsWith('https://')) {
    if (!['/api/csp-report', '/api/best-card-for-me'].includes(source) ||
        target !== 'https://api.creditodds.com' + source.slice(4)) throw Error(source);
    proxies[source] = target;
  } else {
    redirects.push([convert(source), convert(target), status].join(' '));
  }
}
write('_redirects', redirects.join('\n') + '\n');
const { customHeaders } = load(readFileSync('customHttp.yml', 'utf8')).applications[0];
const headers = customHeaders.map(({ pattern, headers }) => [
  pattern.replace(/^\*\*/, '/*').replace('/**', '/*'),
  ...headers.map(({ key, value }) => '  ' + key + ': ' + value),
].join('\n'));
headers.push('https://creditodds.pages.dev/*\n  X-Robots-Tag: noindex');
if (headers.join('\n').split('\n').some(line => line.length > 2000)) throw Error('Header too long');
write('_headers', headers.join('\n') + '\n');
// Only the two same-origin POST endpoints need a function. All pages stay static.
write('_routes.json', JSON.stringify({ version: 1, include: Object.keys(proxies), exclude: [] }));
write('_worker.js', `const targets = new Map(Object.entries(${JSON.stringify(proxies)}));
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const target = targets.get(url.pathname);
    if (!target) return env.ASSETS.fetch(request);
    if (!['OPTIONS', 'POST'].includes(request.method)) return new Response(null, { status: 405 });
    const headers = new Headers();
    for (const key of ['content-type','origin','access-control-request-method','access-control-request-headers']) {
      if (request.headers.has(key)) headers.set(key, request.headers.get(key));
    }
    return fetch(target + url.search, { method: request.method, headers, body: request.body, redirect: 'manual' });
  }
};`);
const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter(f => !f.isDirectory());
if (files.length > 20000) throw Error('Pages file count exceeded');
for (const f of files) {
  if (!f.isFile() || /^(\.env|.*\.map$)/.test(f.name) ||
      statSync(join(f.parentPath, f.name)).size > 25 * 1024 * 1024) throw Error(f.name);
}
console.log('Pages export ready:', files.length, 'files');
