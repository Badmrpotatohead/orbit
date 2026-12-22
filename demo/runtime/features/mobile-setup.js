// Orbit demo mode — the dashboard's Mobile Setup drawer (sidebar > Mobile Setup) on synthetic data. Owner: features workstream.
//
// Answers GET /api/mobile-setup-data the way src/routes/captures.js does (field for field), for a demo machine that has a
// mobile token and a tunnel, so the real drawer (src/dashboard.html loadMobileSetupContent) renders every section: Upload token
// (masked), Desktop URL, Scan to connect (QR), Install as app, Upload photos, iOS shortcut.
// Nothing here is a real address or credential: the host is under the reserved .example domain, the token is the literal word
// "demo-not-a-token", and the QR (made once with the qrcode package, as src/shortcut-generator.js generateQRCode does, then
// inlined) encodes https://demo-workstation.orbit.example/mobile?token=demo-not-a-token, which resolves nowhere.
// Token generate / regenerate answer with the same placeholder and change nothing. Scene: mobile-setup.
(() => {
  const demo = window.__demo;
  if (!demo || demo.__mobileSetupLoaded) return;
  demo.__mobileSetupLoaded = true;
  const fx = demo.fixtures;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const BASE = 'https://demo-workstation.orbit.example';
  const TOKEN = 'demo-not-a-token';
  const QR = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMgAAADICAYAAACtWK6eAAAAAklEQVR4AewaftIAAAfvSURBVO3BUY5jSZIEQdMA739l3f520IHoR2ZV9qyJ4D9SVW+dVNXqpKpWJ1W1Oqmq1UlVrV5ZAPlN1ExAJjVPAfk2NU8BeUrNO0AmNROQb1IzAflN1EwnVbU6qarVSVWtTqpq9cq/oOanAbmlZgLyTWr+BCA31ExAJiDvqLmhZgIyqfk2NT8NyI2TqlqdVNXqpKpWJ1W1euVDQJ5S821qJiA31PwJQG6o+TYgN9RMav4WIE+peeqkqlYnVbU6qarVSVWtXvkPA3JDzQ0gk5pbQG6omYA8peYWkEnNBOSGmv9lJ1W1Oqmq1UlVrU6qavXK/wNAJjXfpuYGkG8CMqm5BWRSMwGZgNxQ8190UlWrk6panVTV6qSqVq98SM1/EZBJzQRkUnMLyA01E5CngLyjZgJyQ80NIN+m5m84qarVSVWtTqpqdVJVq1f+BSC/nZoJyKRmAjKpmYC8o+aGmgnIpGYCMqmZgHwbkEnNtwH5LU6qanVSVauTqlqdVNXqpKpWryzU/H+j5oaad4BMam6ouaFmAvKbqLmh5rc7qarVSVWtTqpqdVJVq1cWQCY1TwGZ1ExAPgFkUvMUkFtqJiCTmqeATGpuAXlKzQRkUjMB+RPU3AAyqZlOqmp1UlWrk6panVTV6pWFmgnIT1PzDpCngNxQM6mZgNxSMwF5Ss0EZFJzS803Abmh5h0g3wRkUnPjpKpWJ1W1Oqmq1UlVrV75kJqngHxCzQRkUnMDyKTmFpBJzU9T8wkgN9TcUPMJNROQSc0EZFLz1ElVrU6qanVSVauTqlrhP3IJyA01E5BJzSeA3FBzA8ik5haQ30LNtwG5oWYCMql5B8hPU3PjpKpWJ1W1Oqmq1UlVrV5ZAJnU/DQg76iZ1ExAbgCZ1HxCzQ0gk5qngExAPqFmUjMBeQrILTUTkKeATGqmk6panVTV6qSqVidVtXrlQ0BuqLmh5h0gk5obQG4AuaHmHSA31PwmaiYgk5obQCY1nwByQ803nVTV6qSqVidVtTqpqhX+I5eA3FDzFJB31PwWQG6pmYBMam4AmdTcAnJDzQTkhpobQP4ENU+dVNXqpKpWJ1W1Oqmq1UlVrV75F9Q8BWRSM6l5B8g3qfk2NU8BmdQ8BeQdNROQG2q+Sc07QG6omYBMQCY1N06qanVSVauTqlqdVNXqlQ8BmdQ8BeQTap4CMqmZ1LwDZFIzqZmATEAmNZ8A8hSQSc0NIJ9QMwH5aSdVtTqpqtVJVa1OqmqF/8gbQJ5SMwGZ1NwCMqmZgExqvgnIO2omIJOaG0BuqLkFZFIzAXlKzbcB+SY1N06qanVSVauTqlqdVNXqlX9BzVNqJiDfpuabgExqPgFkUjOpmYDcAHILyA01E5BvAzKp+RtOqmp1UlWrk6panVTV6pUfAOQpNb+JmgnIO2omNROQp9RMQG6pmYBMaiYgk5rfBMgNNTdOqmp1UlWrk6panVTV6pWFmhtAJjUTkEnNBOQdNROQSc1TQCY1k5p3gExqngLybUCeUjMB+VuA3FDz1ElVrU6qanVSVauTqlq98suoeQfIpGYC8k1APgHkBpBJzbcBmdT8NDW3gExAJjU/7aSqVidVtTqpqtVJVa1eWQC5oWYCMqmZgNxSMwG5oWYCckPNBOSWmhtAngLyCSCTmgnIDTV/ApAbap46qarVSVWtTqpqdVJVq5OqWr2yUDMBmYBMaiYgN9S8A2RS801qJiB/gpoJyFNq3gEyqflpQCY1n1AzAfmmk6panVTV6qSqVidVtXrlD1EzAZmAvKNmAjKpmYBMap5S8w6QCcik5oaaCcik5hNAJjWTmgnIU0BuqZmA/LSTqlqdVNXqpKpWJ1W1wn/kDSCTmqeATGr+FiCTmgnILTU3gDyl5gaQW2omIN+k5hNAbqj5ppOqWp1U1eqkqlYnVbV6ZaHmBpBJzaTmBpC/BcgNNe8AmdT8F6mZgNxQcwPItwGZ1Dx1UlWrk6panVTV6qSqVviPfADIpGYCckPNJ4BMam4A+VvUTED+FjU3gExqvg3IpGYCckPNjZOqWp1U1eqkqlYnVbV6ZQHkKSBPAXlHzQTkKSA31ExA3lFzA8gNNROQT6iZgHwTkN8OyKRmOqmq1UlVrU6qanVSVatXFmr+i9R8E5BbQG6omYBMap5S8w6QSc0E5IaaCcik5hNAbqj5ppOqWp1U1eqkqlYnVbV6ZQHkN1HzFJAbaiYgn1AzAZnU3FDzJ6j5aUDeUfNbnFTV6qSqVidVtTqpqtVJVa1e+RfU/DQgt9TcUPMnqHkKyKRmAjKpmYDcAjKpmYB8k5pPAPkmNdNJVa1Oqmp1UlWrk6pavfIhIE+p+QSQG2omIJOaG2reATKpmdRMQCYgk5pPqPkmNROQCcjfomYCcuOkqlYnVbU6qarVSVWtXvkPU3MDyJ+gZgIyqZnUTEAmIDfUvANkUjMBuQHkT1AzAflpJ1W1Oqmq1UlVrU6qavXK/xggk5oJyARkUvNtQG6omYDcAHILyKTmm4DcUnNDzVNqbpxU1eqkqlYnVbU6qarVKx9S89sBuaFmAnJLzaRmAvKUmgnIpOYdIE8BuaFmUvMJIJOaCcgNNTdOqmp1UlWrk6panVTV6pV/AchvAuQpNTfUTEDeATKpeQrIpOYGkFtqbqiZgNwA8gk13wRkUjOdVNXqpKpWJ1W1OqmqFf4jVfXWSVWtTqpqdVJVq5OqWv0fo7zFsUYmjPkAAAAASUVORK5CYII=';
  const data = () => ({
    mobileUrl: BASE + '/mobile',
    desktopUrl: BASE,
    mobileQrDataUrl: QR,
    uploadToken: 'tok_demo00',
    mobileTokenPlaintext: TOKEN,
    pairedDevices: [],
    hasToken: true,
    hasTunnel: true,
    qrHasToken: true,
    tunnel: { url: BASE, status: 'connected' },
  });
  fx['GET /api/mobile-setup-data'] = () => data();
  demo.route('POST', /^\/api\/mobile-token\/(generate|regenerate)$/, () => ({ token: TOKEN, prefix: 'tok_demo00', demo: true }));

  const wait = async (fn, timeout = 8000, step = 80) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
    return null;
  };
  const scene = {
    title: 'Mobile Setup: the masked upload token, the desktop URL, the QR to scan and the "Install as app" rows',
    async run() {
      try {
        if (demo.ui && demo.ui.reset) await demo.ui.reset();
        const body = () => document.getElementById('mobile-setup-drawer-body');
        const btn = await wait(() => document.getElementById('nav-mobile-setup'), 10000);
        if (!btn) throw new Error('no Mobile Setup button');
        if (!(document.getElementById('mobile-setup-drawer') || {}).classList?.contains('open')) btn.click();
        await wait(() => body() && body().querySelector('.msx-qr-wrap'), 8000);
        await sleep(2600);
        const install = [...body().querySelectorAll('.msx-label-text')].find((el) => /Install as app/.test(el.textContent));
        const section = install && install.closest('.msx-section');
        if (section) section.scrollIntoView({ block: 'center', behavior: 'smooth' });
        await sleep(1200);
      } catch (e) { console.warn('[demo] mobile-setup scene stopped early:', e && e.message); }
    },
  };
  demo.scenes['mobile-setup'] = scene;
})();
