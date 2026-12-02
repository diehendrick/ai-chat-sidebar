// AI Chat Sidebar — "one prompt, all providers" bridge.
//
// Registered by background.js for every configured provider host, in all
// frames. It only acts when it is framed and the parent is this extension's
// compare page: the compare page posts {type:'acs:send', id, text}, we type the
// text into the provider's chat box, submit it, and post back {type:'acs:sent'}.
//
// Provider UIs change often, so everything below is best-effort: known
// selectors first, then generic fallbacks (largest visible textarea /
// contenteditable). Submit tries Enter first and falls back to a Send button.

(() => {
  if (window.top === window) return; // never touch normal tabs
  if (globalThis.__acsBroadcast) return;
  globalThis.__acsBroadcast = true;

  const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;

  const INPUT_SELECTORS = [
    '#prompt-textarea[contenteditable="true"]', // ChatGPT (ProseMirror)
    '#prompt-textarea',
    'rich-textarea .ql-editor[contenteditable="true"]', // Gemini (Quill)
    '#chat-input', // Qwen / DeepSeek
    '#ask-input', // Perplexity
    'textarea[placeholder]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea',
    '[contenteditable="true"]'
  ];

  const SEND_SELECTORS = [
    'button[data-testid="send-button"]',
    '#composer-submit-button',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[aria-label*="发送"]',
    'button[type="submit"]'
  ];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  function usable(el) {
    return visible(el) && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true';
  }

  function findInput() {
    for (const sel of INPUT_SELECTORS) {
      // the composer is usually the last matching field on the page
      const el = [...document.querySelectorAll(sel)].filter(usable).pop();
      if (el) return el;
    }
    return null;
  }

  async function waitForInput(timeoutMs = 8000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const el = findInput();
      if (el) return el;
      await sleep(250);
    }
    return null;
  }

  const isField = (el) => el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement;
  const currentText = (el) => (isField(el) ? el.value : el.innerText || el.textContent || '').trim();

  function fill(el, text) {
    el.focus();
    if (isField(el)) {
      // Use the native setter so React/Vue notice the change.
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    // Rich editors (ProseMirror, Quill, Lexical) all handle insertText.
    document.execCommand('selectAll', false);
    const ok = document.execCommand('insertText', false, text);
    if (!ok || !currentText(el)) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
  }

  function pressEnter(el) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
      }));
    }
  }

  function findSendButton(input) {
    // prefer a button inside the same composer as the input
    const scopes = [input.closest('form'), input.parentElement?.parentElement?.parentElement, document].filter(Boolean);
    for (const scope of scopes) {
      for (const sel of SEND_SELECTORS) {
        const b = [...scope.querySelectorAll(sel)].filter(usable).pop();
        if (b) return b;
      }
    }
    return null;
  }

  async function send(text) {
    const input = await waitForInput();
    if (!input) return { ok: false, error: 'chat box not found (signed in?)' };

    fill(input, text);
    await sleep(300); // let the app enable its Send button
    if (!currentText(input)) return { ok: false, error: 'could not type into the chat box' };

    pressEnter(input);
    await sleep(500);
    if (!currentText(input)) return { ok: true, via: 'enter' };

    const button = findSendButton(input);
    if (button) {
      button.click();
      await sleep(500);
      if (!currentText(input)) return { ok: true, via: 'button' };
    }
    return { ok: false, error: 'typed, but could not submit — press Enter in this pane' };
  }

  window.addEventListener('message', async (e) => {
    if (e.origin !== EXT_ORIGIN || e.source !== window.parent) return;
    const msg = e.data;
    if (!msg || msg.type !== 'acs:send' || typeof msg.text !== 'string') return;
    let result;
    try {
      result = await send(msg.text);
    } catch (err) {
      result = { ok: false, error: String(err?.message ?? err) };
    }
    window.parent.postMessage({ type: 'acs:sent', id: msg.id, ...result }, EXT_ORIGIN);
  });
})();
