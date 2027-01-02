// Shared by every suite that opens Chrome: where Chrome is, and waiting until a page has really finished.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { OFFLINE_CHROME_ARGS } from './mock_upstream.mjs';

const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

/** CHROME_BIN wins, then the usual places on macOS, Linux and Windows. */
export const CHROME = process.env.CHROME_BIN || CHROME_PATHS.find((p) => fs.existsSync(p)) || '';
if (!CHROME) throw new Error('Google Chrome was not found. Install it, or set CHROME_BIN to its full path.');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Starts Chrome on a free port and returns { proc, port }. Its output is not read: a leftover updater process would keep the pipe, and the suite, open. */
export async function launchChrome(profileDir, extraArgs = []) {
  const proc = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, ...extraArgs, ...OFFLINE_CHROME_ARGS, 'about:blank',
  ], { stdio: 'ignore' });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < 150; i += 1) {
    const port = fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').split('\n')[0] : '';
    if (port) return { proc, port };
    await sleep(100);
  }
  proc.kill('SIGKILL');
  throw new Error('Chrome did not start within 15s');
}

const QUIET_MS = 150;
const LIMIT_MS = 15000;
const ANIMATION_MS = 1500;
const REPLY_MS = 3000;

// Runs in every page before its own code. __settle(ms) waits at least ms, and longer while the page is still loading,
// waiting for a reply, changing its content or playing an animation that ends. A page that is already done costs nothing extra.
const PAGE_WATCHER = `(() => {
  if (window.__settle) return;
  let lastChange = performance.now();
  const waiting = new Set();
  const changed = () => { lastChange = performance.now(); };
  new MutationObserver(changed).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const realFetch = window.fetch;
  window.fetch = function (...args) {
    const request = { url: String(args[0]?.url || args[0]), sentAt: performance.now() };
    waiting.add(request);
    return realFetch.apply(this, args).finally(() => { waiting.delete(request); changed(); });
  };
  const busy = (animationsCount) => {
    if (document.readyState !== 'complete') return 'loading';
    // A reply that takes longer than this is a service the suite left out on purpose
    const open = [...waiting].find((q) => performance.now() - q.sentAt < ${REPLY_MS});
    if (open) return 'waiting for a reply from ' + open.url.replace(/[a-zA-Z0-9]{32,}/g, '<key>');
    const a = animationsCount && document.getAnimations().find((x) => x.playState === 'running' && Number.isFinite(x.effect?.getComputedTiming().endTime));
    return a ? 'animation ' + (a.animationName || a.transitionProperty) + ' on ' + (a.effect.target?.id || a.effect.target?.className) : '';
  };
  window.__settle = async (ms = 0) => {
    const pause = (t) => new Promise((r) => setTimeout(r, t));
    const start = performance.now();
    await pause(ms);
    let reason = '';
    while (performance.now() - start < ms + ${LIMIT_MS}) {
      // Animations here end within about a second. In a tab behind another one Chrome stops them halfway, so do not wait forever
      const now = busy(performance.now() - start < ms + ${ANIMATION_MS});
      if (now) { reason = now; changed(); }
      else if (performance.now() - lastChange >= ${QUIET_MS}) return '';
      await pause(25);
    }
    reason = reason || 'its content keeps changing';
    console.warn('__settle: the page was still busy after ${LIMIT_MS / 1000}s: ' + reason);
    return reason;
  };
})()`;

/** Call once per tab, right after Page.enable. */
export async function watchPage(cdp) {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_WATCHER });
  await cdp.send('Runtime.evaluate', { expression: PAGE_WATCHER });
}

/** Waits at least ms, then until the page is quiet. Works across a navigation. */
export async function settle(cdp, ms = 0) {
  await sleep(ms);
  const deadline = Date.now() + LIMIT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await cdp.send('Runtime.evaluate', { expression: 'window.__settle ? __settle() : ""', awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) continue;
      if (res.result.value) console.log(`  [SLOW] the page was still busy after ${LIMIT_MS / 1000}s: ${res.result.value}`);
      return;
    } catch (_) { /* the page was replaced while we waited */ } finally { await sleep(25); }
  }
}
