// Faux leboncoin en HTTPS local : une recherche, protégée ou non par une page de
// blocage calquée sur celle de DataDome (403 et script de captcha-delivery.com).

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const LATENCY_MS = 300; // comme le vrai site : une réponse immédiate masquerait des défauts d'ordre

const nextData = {
  props: { pageProps: { searchData: { ads: [
    { list_id: 1, url: '/ad/billets/1', subject: 'Billet fictif', price: [120] },
  ] } } },
};

const RESULTS = {
  status: 200,
  html: `<title>Recherche</title><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`,
};
const CAPTCHA_HTML = '<title>leboncoin.fr</title><p>Please enable JS and disable any ad blocker</p>'
  + '<script src="https://ct.captcha-delivery.com/c.js"></script>';
const CAPTCHA = { status: 403, html: CAPTCHA_HTML };
const SILENT_CHECK = {
  status: 403,
  html: `${CAPTCHA_HTML}<script>setTimeout(() => { document.cookie = 'checked=1'; location.reload(); }, 2500);</script>`,
};
const SERVER_ERROR = { status: 500, html: '<title>Erreur</title><p>Une erreur est survenue</p>' };

/** Réponses possibles, à choisir séparément pour un onglet, une iframe et un fetch. */
const RESPONSES = {
  results: () => RESULTS,
  captcha: () => CAPTCHA,
  silentCheck: (request) => (request.headers.cookie?.includes('checked=1') ? RESULTS : SILENT_CHECK),
  serverError: () => SERVER_ERROR,
};

export async function startFakeLeboncoin() {
  const certificateDir = mkdtempSync(path.join(tmpdir(), 'faux-leboncoin-'));
  const keyFile = path.join(certificateDir, 'key.pem');
  const certFile = path.join(certificateDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.leboncoin.fr',
    '-keyout', keyFile, '-out', certFile,
  ], { stdio: 'ignore' });
  const credentials = { key: readFileSync(keyFile), cert: readFileSync(certFile) };
  rmSync(certificateDir, { recursive: true });

  const site = { tab: 'results', iframe: 'captcha', fetch: 'captcha' };
  const server = createServer(credentials, async (request, response) => {
    await sleep(LATENCY_MS);
    const client = { document: 'tab', iframe: 'iframe' }[request.headers['sec-fetch-dest']] ?? 'fetch';
    const { status, html } = RESPONSES[site[client]](request);
    response.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'SAMEORIGIN', // l'extension doit le retirer pour lire l'iframe
    });
    response.end(`<!DOCTYPE html>${html}`);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });

  return {
    site,
    chromiumArgs: [
      '--ignore-certificate-errors',
      // Aucune requête ne sort de la machine.
      `--host-resolver-rules=MAP www.leboncoin.fr:443 127.0.0.1:${server.address().port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
    ],
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
