// Measures the core as it is built for browsers in a group:
// `BROWSER=/path/to/chrome node web/measure/run.mjs <people> [devices of each] [slowed down by] [texts]`
// after `sh build.sh web`. The browser is one member; the others live here and are not measured.
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { loadavg, tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import process from 'node:process';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { groupOf } from './people.mjs';

const [size, devices = 1, rate = 1, texts = 200] = process.argv.slice(2).map(Number);
const program = process.env.BROWSER;
if (!program || !size)
  throw new Error('BROWSER names the program of a browser, and people are needed');
const packages = fileURLToPath(new URL('../../../', import.meta.url));
const TYPES = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.ts': 'text/javascript' };
const RULES =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'";
const PAGE =
  '<!doctype html><script type="module" src="/protected-core/web/measure/page.mjs"></script>';
const MB = 1024 * 1024;
const say = (text) => console.error(text);

const group = await groupOf(size, devices, { renewing: 32, writing: 8, spare: 50 });
say(`${size} people with ${devices} each are there`);

/** The largest process of the browser that shows pages, since it was asked last. */
let peak = 0;
const run = promisify(execFile);
async function weigh() {
  const { stdout } = await run('ps', ['-A', '-o', 'pid=,ppid=,rss=,command=']);
  const all = new Map();
  for (const line of stdout.split('\n')) {
    const [, pid, parent, kept, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    if (pid) all.set(Number(pid), { parent: Number(parent), kept: Number(kept) * 1024, command });
  }
  // On Linux there are processes between the browser and its pages.
  const isOurs = (pid) =>
    pid === browser?.pid || (pid > 1 && all.has(pid) && isOurs(all.get(pid).parent));
  for (const [pid, { kept, command }] of all) {
    if (command.includes('--type=renderer') && isOurs(pid)) peak = Math.max(peak, kept);
  }
}
const others = {
  ...group,
  memory: async () => {
    await weigh();
    const browser = peak;
    peak = 0;
    return { browser };
  },
  note: (step) => {
    const [ms, mb] = [(value) => Math.round(value), (value) => (value / MB).toFixed(2)];
    const { total, core, glue, store, blocked, sent, fetched, written, memory } = step;
    say(
      `${step.step}: ${ms(total)} ms (core ${ms(core)}, glue ${ms(glue)}, store ${ms(store)}), page blocked ${ms(blocked)} ms, sent ${mb(sent)}, fetched ${mb(fetched)}, written ${mb(written)}, page ${mb(memory)} MB; load ${loadavg()[0].toFixed(1)}`,
    );
    return {};
  },
};

const { promise: result, resolve: found, reject: failed } = Promise.withResolvers();
const server = createServer((request, response) => {
  const answer = async () => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'POST') {
      const parts = [];
      for await (const part of request) parts.push(part);
      const body = JSON.parse(parts.join(''));
      if (pathname === '/result') {
        found(body);
        return ['text/plain', ''];
      }
      const given = await others[pathname.replace('/others/', '')](body);
      return ['application/json', JSON.stringify(given)];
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
      response.writeHead(200, { 'content-type': type, 'content-security-policy': RULES });
      response.end(body);
    },
    (error) => {
      if (request.method !== 'POST') return response.writeHead(404).end();
      return response.writeHead(500).end(`${error?.stack ?? error}`);
    },
  );
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));

const profile = await mkdtemp(join(tmpdir(), 'protected-core-'));
const browser = spawn(
  program,
  [
    '--headless',
    '--no-first-run',
    '--disable-gpu',
    '--use-mock-keychain',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] },
);
browser.on('error', failed);
const weighing = setInterval(() => void weigh().catch(failed), 200);
const limit = setTimeout(() => failed(new Error('no answer from the browser')), 5_400_000);

/** The page is slowed down by the browser's own tool for that, which does not reach a worker. */
async function visit(address) {
  const debugging = await new Promise((resolve, reject) => {
    let said = '';
    setTimeout(() => reject(new Error('the browser did not start')), 30_000).unref();
    browser.stderr.on('data', (part) => {
      said += part;
      const line = /DevTools listening on (\S+)/.exec(said);
      if (line) resolve(line[1]);
    });
  });
  const socket = new globalThis.WebSocket(debugging);
  await new Promise((resolve) => socket.addEventListener('open', resolve));
  const waiting = new Map();
  socket.addEventListener('message', ({ data }) => {
    const { id, result: given, error } = JSON.parse(data);
    if (error) failed(new Error(error.message));
    waiting.get(id)?.(given);
  });
  const ask = (method, params, sessionId) =>
    new Promise((resolve) => {
      const id = waiting.size + 1;
      waiting.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const { targetInfos } = await ask('Target.getTargets', {});
  const { targetId } = targetInfos.find(({ type }) => type === 'page');
  const { sessionId } = await ask('Target.attachToTarget', { targetId, flatten: true });
  if (rate > 1) await ask('Emulation.setCPUThrottlingRate', { rate }, sessionId);
  await ask('Page.navigate', { url: address }, sessionId);
  return socket;
}

try {
  const place = rate > 1 ? 'page' : 'worker';
  const query = `size=${size}&devices=${devices}&texts=${texts}&place=${place}`;
  const socket = await visit(`http://127.0.0.1:${server.address().port}/?${query}`);
  const { error, ...rest } = await result;
  socket.close();
  console.log(JSON.stringify({ size, devices, rate, place, ...rest }, null, 2));
  if (error) {
    console.error(error);
    process.exitCode = 1;
  }
} finally {
  clearTimeout(limit);
  clearInterval(weighing);
  const ended = new Promise((resolve) => browser.once('exit', resolve));
  if (browser.exitCode === null && browser.kill()) await ended;
  server.close();
  server.closeAllConnections();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
