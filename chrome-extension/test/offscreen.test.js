'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { loadOffscreen } = require('./helpers');

const SEARCH_URL = 'https://www.leboncoin.fr/recherche?text=hellfest';
const CHALLENGE = { ok: false, challenge: true, error: 'pas de __NEXT_DATA__' };
const READABLE_PAGE = { ok: true, data: [{ id: '1' }] };

test('après un captcha, la vérification suivante recharge la page et lit les annonces', async () => {
  const { request, calls } = loadOffscreen({ iframeResults: [CHALLENGE, READABLE_PAGE] });

  const first = await request({ type: 'RENEW_VIA_IFRAME', url: SEARCH_URL });
  const second = await request({ type: 'RENEW_VIA_IFRAME', url: SEARCH_URL });

  assert.equal(first.captcha, true);
  assert.equal(calls.iframesLoaded, 2);
  assert.equal(second.ok, true);
  assert.deepEqual(second.data, READABLE_PAGE.data);
});

test('deux vérifications simultanées chargent leurs iframes l’une après l’autre, même si la première échoue', async () => {
  const { request, calls } = loadOffscreen({ iframeResults: [CHALLENGE, READABLE_PAGE] });

  const firstRequest = request({ type: 'RENEW_VIA_IFRAME', url: SEARCH_URL });
  const secondRequest = request({ type: 'RENEW_VIA_IFRAME', url: SEARCH_URL });
  await Promise.resolve();
  assert.equal(calls.iframesLoaded, 1);

  const [first, second] = await Promise.all([firstRequest, secondRequest]);
  assert.equal(first.captcha, true);
  assert.equal(second.ok, true);
});
