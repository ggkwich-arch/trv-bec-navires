/* Service worker — TRV & BEC Navires (v11).
 * v11 = correctif du 2026-12-11 au soir. La 2.0 s'affichait avec le
 * nouveau look mais restait sur « Chargement… » : le nouvel index.html
 * était servi avec l'ANCIEN app.js resté en cache (cache-first), et le
 * vieux code plantait sur un id qui n'existe plus (btnToggleLayout),
 * avant tout rendu. Reproduit localement au caractère près.
 * Règles maintenant :
 * - pages, app.js et styles.css : RÉSEAU D'ABORD, repli sur le cache
 *   hors-ligne. Un nouvel HTML ne peut donc jamais rouler avec un vieux
 *   app.js quand il y a du réseau, et hors-ligne on ressert le dernier
 *   ensemble cohérent mis en cache.
 * - data/vessels.json et data/ais_verification.json : réseau d'abord,
 *   repli sur le cache (dernières données connues).
 * - icônes et reste : cache d'abord, puis réseau.
 * - le précache contourne le cache HTTP du navigateur (cache: 'reload') :
 *   GitHub Pages sert les fichiers avec un max-age, et un addAll ordinaire
 *   pouvait précacher un app.js périmé dans le nouveau cache.
 * - à chaque nouvelle version du cache, les anciens caches sont supprimés.
 */
const CACHE = 'trv-bec-v11';

const PRECACHE = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// Réseau d'abord, cache en repli. ignoreSearch : une navigation avec un
// « ?v=... » anti-cache retrouve quand même la page hors-ligne.
function networkFirst(request) {
  return fetch(request)
    .then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    })
    .catch(() => caches.match(request, { ignoreSearch: true }));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // on ne met en cache que le site lui-même

  // Données, pages et code : réseau d'abord. C'est ce qui empêche un
  // nouvel index.html de rouler avec un vieux app.js.
  if (
    request.mode === 'navigate' ||
    /\.(?:html|js|css|json)$/.test(url.pathname) ||
    url.pathname.endsWith('/')
  ) {
    event.respondWith(networkFirst(request));
    return;
  }

  // Le reste (icônes) : cache d'abord, puis réseau.
  event.respondWith(
    caches.match(request).then(
      (cached) =>
        cached ||
        fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
    )
  );
});
