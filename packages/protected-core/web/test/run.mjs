// Runs page.mjs in a real browser: `BROWSER=/path/to/chrome node web/test/run.mjs` after `sh build.sh web`.
// The page is served with the rules a site should have, and posts what it found.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

const packages = fileURLToPath(new URL('../../../', import.meta.url));
const TYPES = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.ts': 'text/javascript' };
// A worker goes by the rules its own file comes with: only there WebAssembly has to be allowed, and the
// page keeps the stricter ones.
const PAGE_RULES = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'";
const WORKER_RULES = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";
const PAGE =
  '<!doctype html><script type="module" src="/protected-core/web/test/page.mjs"></script>';

const { promise: result, resolve: found, reject: failed } = Promise.withResolvers();
const server = createServer((request, response) => {
  const answer = async () => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'POST') {
      const parts = [];
      for await (const part of request) parts.push(part);
      found(JSON.parse(Buffer.concat(parts).toString()));
      return ['text/plain', ''];
    }
    if (pathname === '/') return ['text/html', PAGE];
    const path = normalize(pathname);
    const type = extname(path);
    const bytes = await readFile(join(packages, path));
    if (type === '.ts') return [TYPES[type], stripTypeScriptTypes(bytes.toString())];
    return [TYPES[type] ?? 'application/wasm', bytes];
  };
  answer().then(
    ([type, body]) => {
      const rules = request.url?.includes('/web/dist/') ? WORKER_RULES : PAGE_RULES;
      response.writeHead(200, { 'content-type': type, 'content-security-policy': rules });
      response.end(body);
    },
    () => response.writeHead(404).end(),
  );
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));

const program = process.env.BROWSER;
if (!program) throw new Error('BROWSER names the program of a browser');
const profile = await mkdtemp(join(tmpdir(), 'protected-core-'));
const browser = spawn(
  program,
  [
    '--headless',
    '--no-first-run',
    '--disable-gpu',
    `--user-data-dir=${profile}`,
    `http://127.0.0.1:${server.address().port}/`,
  ],
  { stdio: 'ignore' },
);
browser.on('error', failed);
const limit = setTimeout(() => failed(new Error('no answer from the browser')), 60_000);
try {
  const { error, ...rest } = await result;
  console.log(JSON.stringify(rest, null, 2));
  if (error) {
    console.error(error);
    process.exitCode = 1;
  }
} finally {
  clearTimeout(limit);
  const ended = new Promise((resolve) => browser.once('exit', resolve));
  if (browser.exitCode === null && browser.kill()) await ended;
  server.close();
  server.closeAllConnections();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
