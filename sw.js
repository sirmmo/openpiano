/* Offline support for the installed app (a tablet on the piano, say): keeps a copy of
 * every file so OpenPiano opens without internet. It always asks the network first, so
 * a new version shows up straight away; the saved copy is used only when there is no
 * network at all (not when it is just slow: mixing saved and new files would break the
 * app). Linking two screens still needs the internet to find each other. */
const CACHE = 'openpiano-4';
const ASSETS = [
  './', 'manifest.webmanifest', 'icon.svg',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png',
  'css/style.css',
  'js/core.js', 'js/notes.js', 'js/settings.js', 'js/i18n.js', 'js/audio.js', 'js/midi.js',
  'js/keyboard.js', 'js/staff.js', 'js/score.js', 'js/hanon.js', 'js/czerny.js', 'js/songs.js',
  'js/midifile.js', 'js/mode-free.js', 'js/mode-songs.js', 'js/mode-quiz.js', 'js/theory.js',
  'js/mode-theory.js', 'js/main.js', 'js/relay.js', 'js/link.js', 'js/pwa.js',
  'js/vendor/peerjs.min.js', 'sounds/piano.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('openpiano-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

/** Cache key: the address without ?query and #hash (so ?join=ABCD opens the saved page). */
function keyOf(req) {
  const u = new URL(req.url);
  u.search = '';
  u.hash = '';
  return u.href;
}

async function handle(req) {
  const key = keyOf(req);
  const net = fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(key, copy));
    }
    return res;
  });
  try {
    return await net;
  } catch (e) { // offline
    const saved = await caches.match(key);
    if (saved) return saved;
    if (req.mode === 'navigate') return caches.match(new URL('./', self.registration.scope).href);
    return Response.error();
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(handle(req));
});
