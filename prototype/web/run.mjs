// Runs the core in real browser engines. Usage:
// node run.mjs <folder of playwright-core> [program of Firefox] [program of WebKit]
import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';

const here = import.meta.dirname;
const { chromium, webkit } = createRequire(import.meta.url)(process.argv[2]);
const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
let reported = () => {};
const server = createServer(async (request, response) => {
  if (request.method === 'POST') {
    let body = '';
    for await (const part of request) body += part;
    response.end();
    reported(JSON.parse(body));
    return;
  }
  const path = normalize(new URL(request.url, 'http://x').pathname);
  try {
    const body = await readFile(join(here, path));
    response.setHeader('content-type', types[extname(path)] ?? 'application/octet-stream');
    response.setHeader('content-security-policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}/measure.html`;

for (const engine of process.argv[4] ? [chromium, webkit] : [chromium]) {
  const browser = await engine.launch(engine === webkit ? { executablePath: process.argv[4] } : {});
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  const show = (what, value) => console.log(JSON.stringify({ engine: engine.name(), version: browser.version(), what, ...value }));
  show('worker', await page.evaluate(() => window.inWorker()));
  if (engine === chromium) {
    // The brake of the browser reaches the page only, so the same work runs there once more.
    const tools = await context.newCDPSession(page);
    for (const rate of [1, 4, 6]) {
      await tools.send('Emulation.setCPUThrottlingRate', { rate });
      show(`page, ${rate} times slower`, await page.evaluate(() => window.inPage()));
    }
    await tools.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
  await page.evaluate(() => window.store());
  await page.reload();
  show('stored key', await page.evaluate(() => window.steal()));
  await browser.close();
}

if (process.argv[3]) {
  const profile = await mkdtemp(join(tmpdir(), 'firefox-'));
  const answer = new Promise((done) => (reported = done));
  const firefox = spawn(process.argv[3], ['--headless', '--no-remote', '--profile', profile, `${url}#report`], { stdio: 'ignore' });
  const late = new Promise((done) => setTimeout(done, 60_000, 'no answer in a minute'));
  console.log(JSON.stringify({ engine: 'firefox', answer: await Promise.race([answer, late]) }));
  firefox.kill();
}
server.close();
process.exit(0);
