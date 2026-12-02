// End-to-end test for "one prompt, all providers" in the compare view.
// Serves three fake chat pages and checks that a single Enter in the compare
// composer reaches each of them:
//   /textarea  — plain <textarea>, submits on Enter (DeepSeek/Qwen style)
//   /editable  — contenteditable, ignores Enter, has a Send button (rich-editor style)
//   /none      — no chat box at all, must report an error instead of hanging
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const BROWSER = process.env.BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const EXT = path.resolve('extension');
const CDP_PORT = 9343;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-prof-'));

const hits = [];
const PAGES = {
  '/textarea': `<!doctype html><textarea id="chat-input" placeholder="Message"></textarea>
    <script>
      const t = document.getElementById('chat-input');
      t.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && t.value.trim()) {
          e.preventDefault();
          fetch('/hit?p=textarea&t=' + encodeURIComponent(t.value));
          t.value = '';
        }
      });
    </script>`,
  '/editable': `<!doctype html>
    <div id="box" contenteditable="true" role="textbox" style="min-height:40px;border:1px solid #999"></div>
    <button aria-label="Send message" id="go">Send</button>
    <script>
      const box = document.getElementById('box');
      document.getElementById('go').addEventListener('click', () => {
        const text = box.innerText.trim();
        if (!text) return;
        fetch('/hit?p=editable&t=' + encodeURIComponent(text));
        box.textContent = '';
      });
    </script>`,
  '/none': `<!doctype html><p>Please sign in.</p>`
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/hit') {
    hits.push({ page: u.searchParams.get('p'), text: u.searchParams.get('t') });
    res.end('ok');
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(PAGES[u.pathname] ?? 'not found');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const child = spawn(BROWSER, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-dev-shm-usage', '--disable-features=DisableLoadExtensionCommandLineSwitch',
  `--user-data-dir=${profile}`, `--load-extension=${EXT}`, `--remote-debugging-port=${CDP_PORT}`, 'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, pass, detail) => checks.push({ name, pass, detail });

try {
  let version;
  for (let i = 0; i < 60 && !version; i++) {
    try { const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); if (r.ok) version = await r.json(); } catch {}
    if (!version) await sleep(500);
  }
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); }
  });
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

  let sw;
  for (let i = 0; i < 40 && !sw; i++) {
    const { targetInfos } = await send('Target.getTargets');
    sw = targetInfos.find((t) => t.type === 'service_worker' && /\/background\.js$/.test(t.url));
    if (!sw) await sleep(400);
  }
  const extId = new URL(sw.url).host;

  async function open(url) {
    const { targetId } = await send('Target.createTarget', { url });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    return sessionId;
  }
  const evaluate = async (s, expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, s)).result?.value;

  // point the providers at the fake chat pages
  const base = `http://127.0.0.1:${PORT}`;
  const setup = await open(`chrome-extension://${extId}/sidepanel.html`);
  await sleep(1200);
  await evaluate(setup, `chrome.storage.local.set({
    providers: [
      { name: 'Textarea', url: '${base}/textarea' },
      { name: 'Editable', url: '${base}/editable' },
      { name: 'NoInput', url: '${base}/none' }
    ],
    comparePaneIndexes: [0, 1, 2]
  }).then(() => true)`);
  await sleep(1200);

  const registered = await evaluate(setup, `chrome.scripting.getRegisteredContentScripts().then(r => JSON.stringify(r.map(s => s.matches)))`);
  check('helper registered for provider hosts', /127\.0\.0\.1/.test(registered ?? ''), registered);

  const cmp = await open(`chrome-extension://${extId}/compare.html`);
  await sleep(3000);

  const label = await evaluate(cmp, `document.getElementById('send').textContent`);
  check('send button shows pane count', label === 'Send to 3', label);

  const PROMPT = 'Hello from one prompt';
  await evaluate(cmp, `(() => {
    const t = document.getElementById('prompt');
    t.value = ${JSON.stringify(PROMPT)};
    t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return true;
  })()`);

  await sleep(10000); // /none waits ~8s for a chat box before giving up

  const statuses = JSON.parse(await evaluate(cmp, `JSON.stringify([...document.querySelectorAll('.pane')].map(p => ({
    name: p.querySelector('.pane-bar span').textContent,
    status: p.querySelector('.pane-status').textContent,
    kind: p.querySelector('.pane-status').dataset.kind
  })))`));
  const promptLeft = await evaluate(cmp, `document.getElementById('prompt').value`);

  const byPage = (p) => hits.filter((h) => h.page === p);
  check('Enter reaches the textarea provider', byPage('textarea').length === 1 && byPage('textarea')[0].text === PROMPT, JSON.stringify(byPage('textarea')));
  check('Send-button fallback reaches the rich-editor provider', byPage('editable').length === 1 && byPage('editable')[0].text === PROMPT, JSON.stringify(byPage('editable')));
  check('successful panes show Sent', statuses.filter((s) => s.kind === 'ok').length === 2, JSON.stringify(statuses));
  check('pane without a chat box reports an error', statuses.find((s) => s.name === 'NoInput')?.kind === 'error', JSON.stringify(statuses));
  check('prompt box cleared after sending', promptLeft === '', JSON.stringify(promptLeft));

  const ok = checks.every((c) => c.pass);
  console.log(JSON.stringify({ ok, checks }, null, 2));
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e), checks }, null, 2));
  process.exitCode = 1;
} finally {
  try { child.kill(); } catch {}
  server.close();
  await sleep(400);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
