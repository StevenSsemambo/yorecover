// YoRecover service worker: makes the app work with no internet after the first visit.
// VERSION is replaced at deploy time by scripts/stamp.mjs with a hash of all files, so
// every release gets its own cache and old caches are removed.
const VERSION = 'dev';
const CACHE = 'yorecover-' + VERSION;

const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/sort.js',
  'js/sinks.js',
  'js/splash.js',
  'js/desktop.js',
  'js/zip.js',
  'js/worker.js',
  'js/engine/index.js',
  'js/engine/util.js',
  'js/engine/source.js',
  'js/engine/carve.js',
  'js/engine/fatfs.js',
  'js/engine/ntfs.js',
  'js/engine/ext4.js',
  'js/engine/bootfix.js',
  'js/engine/mapfile.js',
  'js/engine/advisor.js',
  'js/engine/sha256.js',
  'js/engine/validate.js',
  'js/engine/tasks.js',
  'icons/icon.svg',
  'icons/saymytech.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'fonts/atkinson-hyperlegible-next-latin-400-normal.woff2',
  'fonts/atkinson-hyperlegible-next-latin-ext-400-normal.woff2',
  'fonts/atkinson-hyperlegible-next-latin-600-normal.woff2',
  'fonts/atkinson-hyperlegible-next-latin-ext-600-normal.woff2',
  'fonts/atkinson-hyperlegible-next-latin-700-normal.woff2',
  'fonts/atkinson-hyperlegible-next-latin-ext-700-normal.woff2',
  'fonts/chakra-petch-latin-700-normal.woff2',
  'fonts/chakra-petch-latin-ext-700-normal.woff2',
];

self.addEventListener('install', (event) => {
  // A new version waits until the person chooses to update (or closes every tab), so
  // an update can never interrupt a recovery that is running.
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => /^(free|yo)recover-/.test(k) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      try {
        return await fetch(req);
      } catch (e) {
        if (req.mode === 'navigate') {
          const home = await cache.match('index.html');
          if (home) return home;
        }
        throw e;
      }
    }),
  );
});
