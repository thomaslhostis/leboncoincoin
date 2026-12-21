// Recette automatique : la vraie extension dans Chromium, face à un faux leboncoin.
// Chaque scénario a son navigateur et son site, ils se jouent donc en parallèle.

import assert from 'node:assert';
import { describe, test } from 'node:test';
import { launchWithExtension, waitUntil } from './browser.mjs';
import { startFakeLeboncoin } from './fake-leboncoin.mjs';

const SEARCH_URL = 'https://www.leboncoin.fr/recherche?text=hellfest';
const MONITOR = { id: 'm1', name: 'Hellfest', url: SEARCH_URL, enabled: true, frequency: 5 };
const OTHER_MONITOR = { ...MONITOR, id: 'm2', name: 'Vélo', url: 'https://www.leboncoin.fr/recherche?text=velo' };

async function startExtension(t, responses, monitors = [MONITOR]) {
  const leboncoin = await startFakeLeboncoin();
  t.after(leboncoin.close);
  Object.assign(leboncoin.site, responses);
  const browser = await launchWithExtension(leboncoin.chromiumArgs);
  t.after(browser.close);

  // Les notifications et les onglets réels sont notés au passage.
  await browser.evaluate(`{
    globalThis.shownNotifications = [];
    globalThis.openedTabs = 0;
    const createNotification = chrome.notifications.create.bind(chrome.notifications);
    chrome.notifications.create = (id, options) => {
      shownNotifications.push(options.message);
      return createNotification(id, options);
    };
    chrome.tabs.onCreated.addListener(() => { openedTabs += 1; });
    chrome.storage.local.set({ monitors: ${JSON.stringify(monitors)}, snapshots: { m1: { seen: ['1'] }, m2: { seen: ['1'] } } });
  }`);

  return {
    leboncoin,
    evaluate: browser.evaluate,
    check: () => browser.evaluate("checkPage('m1')"),
    monitor: async () => (await browser.evaluate("chrome.storage.local.get('monitors')")).monitors[0],
    captchaNotifications: async () =>
      (await browser.evaluate('shownNotifications')).filter((message) => /captcha/.test(message)),
    openedTabs: () => browser.evaluate('openedTabs'),
    leboncoinTabs: () => browser.evaluate("chrome.tabs.query({ url: 'https://www.leboncoin.fr/*' }).then((tabs) => tabs.length)"),
  };
}

describe('captcha', { concurrency: true, timeout: 60_000 }, () => {
  test('leboncoin bloque l’iframe invisible mais s’affiche dans un onglet : aucune notification de captcha', async (t) => {
    const extension = await startExtension(t, { tab: 'results' });

    await extension.check();

    assert.deepEqual(await extension.captchaNotifications(), []);
    const monitor = await extension.monitor();
    assert.equal(monitor.lastError, null);
    assert.equal(monitor.lastCount, 1);
    await waitUntil(async () => (await extension.leboncoinTabs()) === 0, { label: 'fermeture de l’onglet' });
  });

  test('des surveillances vérifiées en même temps se lisent dans l’iframe invisible, sans ouvrir d’onglet', async (t) => {
    const extension = await startExtension(t, { iframe: 'results' }, [MONITOR, OTHER_MONITOR]);

    await extension.evaluate("Promise.all([checkPage('m1'), checkPage('m2')]).then(() => true)");

    assert.equal(await extension.openedTabs(), 0);
    const { monitors } = await extension.evaluate("chrome.storage.local.get('monitors')");
    assert.deepEqual(monitors.map((monitor) => monitor.lastError), [null, null]);
  });

  test('la vérification silencieuse se termine toute seule : aucune notification de captcha', async (t) => {
    const extension = await startExtension(t, { tab: 'silentCheck' });

    await extension.check();

    assert.deepEqual(await extension.captchaNotifications(), []);
    assert.equal((await extension.monitor()).lastError, null);
  });

  test('une page d’erreur de leboncoin n’est pas un captcha', async (t) => {
    const extension = await startExtension(t, { fetch: 'serverError', iframe: 'serverError', tab: 'serverError' });

    await extension.check();

    assert.deepEqual(await extension.captchaNotifications(), []);
    const monitor = await extension.monitor();
    assert.ok(monitor.lastError);
    assert.ok(!monitor.captchaNotified);
  });

  test('un vrai captcha est notifié une fois, sans rouvrir d’onglet, et l’alerte s’efface après résolution', async (t) => {
    const extension = await startExtension(t, { tab: 'captcha' });

    await extension.check();
    await extension.check();

    assert.equal((await extension.captchaNotifications()).length, 1);
    assert.equal(await extension.openedTabs(), 1);
    assert.equal((await extension.monitor()).captchaNotified, true);

    extension.leboncoin.site.tab = 'results';
    await extension.evaluate(`chrome.tabs.create({ url: '${SEARCH_URL}' }).then(() => true)`);
    await waitUntil(async () => !(await extension.monitor()).captchaNotified, { label: 'effacement de l’alerte' });
    await waitUntil(
      async () => (await extension.evaluate('chrome.notifications.getAll().then((all) => Object.keys(all).length)')) === 0,
      { label: 'retrait de la notification' },
    );
  });
});
