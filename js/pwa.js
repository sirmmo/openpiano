/* Installable app: registers the offline copy (sw.js), offers "Install" in Settings
 * (Chrome/Edge/Android) or explains Add to Home Screen (iPad/iPhone), and keeps the
 * screen awake while OpenPiano is open, so a tablet on the piano doesn't go dark
 * in the middle of a song. */
(function () {
  'use strict';
  const OP = window.OP;
  const $ = (s) => document.querySelector(s);

  const standalone = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  const apple = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch((e) => console.warn('offline copy', e)));
  }

  let prompt = null;
  function render() {
    const row = $('#installRow');
    if (!row) return;
    row.hidden = standalone() || (!prompt && !apple);
    $('#installBtn').hidden = !prompt;
    $('#installApple').hidden = !!prompt || !apple;
  }
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); prompt = e; render(); });
  window.addEventListener('appinstalled', () => { prompt = null; render(); OP.app.toast(OP.t('installed')); });
  $('#installBtn').addEventListener('click', async () => {
    if (!prompt) return;
    const p = prompt;
    prompt = null;
    p.prompt();
    try { await p.userChoice; } catch (e) { /* closed */ }
    render();
  });
  $('#settingsBtn').addEventListener('click', render);
  render();

  /* Keep the screen on while the page is visible (where the browser allows it). */
  let lock = null;
  async function wake() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || lock) return;
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } catch (e) { lock = null; /* not allowed now (battery saver, no tap yet) */ }
  }
  document.addEventListener('visibilitychange', wake);
  ['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, wake, { capture: true }));
  wake();
})();
