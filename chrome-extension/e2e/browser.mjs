// Lance un Chromium sans fenêtre avec l'extension chargée, piloté par le protocole
// DevTools. Aucune dépendance : Chrome lui-même n'accepte plus --load-extension,
// il faut donc un Chromium (celui de Playwright, ou CHROMIUM_PATH).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

const EXTENSION_DIR = path.join(import.meta.dirname, '..');
// Chromium déduit l'identifiant d'une extension non empaquetée de son chemin. Il sert à
// ne pas la confondre avec les extensions internes, qui ont aussi un background.js.
const EXTENSION_ID = createHash('sha256').update(EXTENSION_DIR).digest('hex').slice(0, 32)
  .replace(/./g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
const PLAYWRIGHT_CACHE = path.join(homedir(), 'Library/Caches/ms-playwright');

const RESPONSE_TIMEOUT = 45_000;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(condition, { timeout = 15_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await condition();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`Délai dépassé : ${label}`);
}

function findChromium() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const builds = existsSync(PLAYWRIGHT_CACHE)
    ? readdirSync(PLAYWRIGHT_CACHE).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
    : [];
  for (const build of builds) {
    for (const platform of ['chrome-mac-arm64', 'chrome-mac']) {
      const platformDir = path.join(PLAYWRIGHT_CACHE, build, platform);
      const app = existsSync(platformDir) && readdirSync(platformDir).find((name) => name.endsWith('.app'));
      if (app) return path.join(platformDir, app, 'Contents/MacOS', app.replace('.app', ''));
    }
  }
  throw new Error('Chromium introuvable : `npx playwright install chromium`, ou renseigner CHROMIUM_PATH');
}

/** Démarre le navigateur ; `evaluate` exécute une expression dans le service worker. */
export async function launchWithExtension(extraArgs = []) {
  const profile = mkdtempSync(path.join(tmpdir(), 'leboncoincoin-e2e-'));
  const chromium = spawn(findChromium(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--load-extension=${EXTENSION_DIR}`, `--disable-extensions-except=${EXTENSION_DIR}`,
    '--no-first-run', '--no-default-browser-check', ...extraArgs, 'about:blank',
  ], { stdio: 'ignore' });
  const exited = new Promise((resolve) => { chromium.once('exit', resolve); });

  const close = async () => {
    chromium.kill('SIGKILL');
    await exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    const [port, browserPath] = await waitUntil(
      () => existsSync(portFile) && readFileSync(portFile, 'utf8').split('\n'),
      { label: 'démarrage de Chromium' },
    );
    const send = await connect(`ws://127.0.0.1:${port}${browserPath}`);

    const worker = await waitUntil(async () => {
      const { targetInfos } = await send('Target.getTargets');
      return targetInfos.find((t) => t.url === `chrome-extension://${EXTENSION_ID}/background.js`);
    }, { label: 'service worker de l’extension' });
    const { sessionId } = await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });

    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send(
        'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId,
      );
      if (exceptionDetails) {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      }
      return result.value;
    };
    // Le worker est visible avant d'avoir exécuté background.js.
    await waitUntil(() => evaluate("typeof chrome !== 'undefined' && typeof checkPage === 'function'"),
      { label: 'démarrage de background.js' });
    return { evaluate, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map();
  let lastId = 0;
  socket.onmessage = (event) => {
    const { id, result, error } = JSON.parse(event.data);
    if (!pending.has(id)) return;
    const { resolve, reject } = pending.get(id);
    pending.delete(id);
    if (error) reject(new Error(error.message));
    else resolve(result);
  };
  return (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    lastId += 1;
    const id = lastId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Sans réponse de Chromium : ${method}`));
    }, RESPONSE_TIMEOUT);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
}
