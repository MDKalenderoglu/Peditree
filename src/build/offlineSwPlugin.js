/**
 * offlineSwPlugin.js — zero-dependency Vite build plugin that emits a
 * network-first offline Service Worker (`dist/sw.js`).
 *
 * Keeps PediTree's clinical safety guarantees intact:
 *   - Strictly same-origin (never caches or intercepts external requests).
 *   - Never calls `skipWaiting()` automatically during install, so an open
 *     clinic tab never mixes old and new bundles mid-patient.
 *   - Activates a new version only after the user clicks "Yenile"
 *     (`{ type: 'SKIP_WAITING' }`).
 *   - Navigates network-first with `/index.html` offline fallback; hashed
 *     `/assets/*` files are cache-first.
 */
import { createHash } from 'node:crypto';

export const STATIC_SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.png',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
];

export function buildServiceWorkerSource(assetPaths, cacheVersion) {
  const unique = [...new Set(assetPaths)]
    .filter((p) => typeof p === 'string' && p.startsWith('/') && p !== '/sw.js' && !p.endsWith('.map'))
    .sort();
  const version = String(cacheVersion || 'dev');

  return `/* PediTree offline service worker — generated at build time */
const CACHE_PREFIX = 'peditree-';
const CACHE_NAME = CACHE_PREFIX + ${JSON.stringify(version)};
const PRECACHE = ${JSON.stringify(unique, null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE))
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js') return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
`;
}

export function offlineSwPlugin() {
  return {
    name: 'peditree-offline-sw',
    apply: 'build',
    generateBundle(_, bundle) {
      const entries = Object.keys(bundle)
        .filter((name) => name !== 'sw.js' && !name.endsWith('.map'))
        .sort();

      const hash = createHash('sha256');
      for (const name of entries) {
        const item = bundle[name];
        const body = item.type === 'chunk' ? item.code : item.source;
        hash.update(name);
        hash.update('\0');
        hash.update(body || '');
        hash.update('\0');
      }
      const version = hash.digest('hex').slice(0, 8);
      const allPaths = [...STATIC_SHELL, ...entries.map((name) => '/' + name)];

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: buildServiceWorkerSource(allPaths, version),
      });
    },
  };
}
