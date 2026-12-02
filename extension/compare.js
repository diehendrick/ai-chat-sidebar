// Clash of GPTs — mirrors the native BrowserOS multi-pane comparison view
// (clash_of_gpts_coordinator.cc: pane_count / pane_providers / last_urls).

const DEFAULT_PROVIDERS = [
  { name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { name: 'Gemini', url: 'https://gemini.google.com/app' },
  { name: 'DeepSeek', url: 'https://chat.deepseek.com/' },
  { name: 'Qwen', url: 'https://chat.qwen.ai/' },
  { name: 'Perplexity', url: 'https://www.perplexity.ai/' }
];

const grid = document.getElementById('grid');
const chips = document.getElementById('chips');
const composer = document.getElementById('composer');
const promptBox = document.getElementById('prompt');
const sendBtn = document.getElementById('send');

const SEND_TIMEOUT_MS = 15000;

// provider index -> { frame, status } for the panes currently on screen
const panes = new Map();

let providers = DEFAULT_PROVIDERS.slice();
let active = [0, 1, 2, 3]; // pane_providers

async function loadState() {
  const stored = await chrome.storage.local.get(['providers', 'comparePaneIndexes']);
  if (Array.isArray(stored.providers) && stored.providers.length) providers = stored.providers;
  if (Array.isArray(stored.comparePaneIndexes) && stored.comparePaneIndexes.length) {
    active = stored.comparePaneIndexes.filter((i) => Number.isInteger(i) && i < providers.length);
  }
  if (!active.length) active = providers.map((_, i) => i).slice(0, 4);
}

function renderChips() {
  chips.replaceChildren(
    ...providers.map((p, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = p.name || p.url;
      b.setAttribute('aria-pressed', String(active.includes(i)));
      b.addEventListener('click', () => toggle(i));
      return b;
    })
  );
}

function pane(index) {
  const provider = providers[index];
  const wrap = document.createElement('section');
  wrap.className = 'pane';

  const bar = document.createElement('div');
  bar.className = 'pane-bar';

  const label = document.createElement('span');
  label.textContent = provider.name || provider.url;

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.textContent = 'Reload';
  reloadBtn.title = 'Reload this pane';

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.textContent = 'Open tab';
  openBtn.title = 'Open in a normal tab';

  const frame = document.createElement('iframe');
  frame.title = provider.name;
  frame.allow = 'microphone; camera; clipboard-read; clipboard-write; fullscreen; autoplay';
  frame.src = provider.url;

  reloadBtn.addEventListener('click', () => {
    frame.src = 'about:blank';
    setTimeout(() => { frame.src = provider.url; }, 40);
  });
  openBtn.addEventListener('click', () => chrome.tabs.create({ url: provider.url }));

  const status = document.createElement('span');
  status.className = 'pane-status';
  status.setAttribute('role', 'status');

  bar.append(label, status, reloadBtn, openBtn);
  wrap.append(bar, frame);
  panes.set(index, { frame, status, provider });
  return wrap;
}

function renderGrid() {
  panes.clear();
  updateSendLabel();
  grid.dataset.panes = String(active.length);
  if (!active.length) {
    const p = document.createElement('div');
    p.className = 'empty';
    p.textContent = 'Pick at least one provider above.';
    grid.replaceChildren(p);
    return;
  }
  if (active.length === 3) {
    // 2 columns, second row gets the third pane plus empty filler
    grid.style.gridTemplateRows = '1fr 1fr';
  }
  grid.replaceChildren(...active.map((i) => pane(i)));
}

async function toggle(index) {
  active = active.includes(index) ? active.filter((i) => i !== index) : [...active, index].sort((a, b) => a - b);
  await chrome.storage.local.set({ comparePaneIndexes: active });
  renderChips();
  renderGrid();
}

/* ------------------------------------------------ one prompt, all panes */

function setStatus(status, text, kind = '') {
  status.textContent = text;
  status.title = text;
  status.dataset.kind = kind;
}

function updateSendLabel() {
  const n = active.length;
  sendBtn.textContent = n === 1 ? 'Send' : `Send to ${n}`;
  sendBtn.disabled = n === 0;
}

let nextId = 1;
const waiting = new Map(); // message id -> resolve

window.addEventListener('message', (e) => {
  const msg = e.data;
  if (!msg || msg.type !== 'acs:sent' || !waiting.has(msg.id)) return;
  // only accept replies from our own pane frames
  if (![...panes.values()].some((p) => p.frame.contentWindow === e.source)) return;
  waiting.get(msg.id)(msg);
  waiting.delete(msg.id);
});

function sendToPane({ frame, status }, text) {
  const id = nextId++;
  setStatus(status, 'Sending…');
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ ok: false, error: 'no response — is the page loaded and signed in?' });
    }, SEND_TIMEOUT_MS);
    waiting.set(id, (res) => { clearTimeout(timer); resolve(res); });
    // targetOrigin '*' is fine: the receiver checks that the sender is us.
    frame.contentWindow?.postMessage({ type: 'acs:send', id, text }, '*');
  }).then((res) => {
    if (res.ok) setStatus(status, 'Sent ✓', 'ok');
    else setStatus(status, `⚠ ${res.error}`, 'error');
    return res;
  });
}

async function broadcast() {
  const text = promptBox.value.trim();
  if (!text || !panes.size) return;
  sendBtn.disabled = true;
  try {
    const results = await Promise.all([...panes.values()].map((p) => sendToPane(p, text)));
    if (results.some((r) => r.ok)) {
      promptBox.value = '';
      autosize();
    }
  } finally {
    updateSendLabel();
    promptBox.focus();
  }
}

function autosize() {
  promptBox.style.height = 'auto';
  promptBox.style.height = `${Math.min(promptBox.scrollHeight + 2, 160)}px`;
}

composer.addEventListener('submit', (e) => { e.preventDefault(); broadcast(); });
promptBox.addEventListener('input', autosize);
promptBox.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    broadcast();
  }
});

(async function init() {
  // make sure the in-frame helper is registered for every provider host
  await chrome.runtime.sendMessage({ type: 'resyncRules' }).catch(() => {});
  await loadState();
  renderChips();
  renderGrid();
  promptBox.focus();
})();
