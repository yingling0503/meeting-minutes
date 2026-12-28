'use strict';
const cacheName = 'yl4-' + self.registration.scope + '-v4-0-1';
const paths = [
  './', 'index.html', 'app.css', 'icons.js', 'storage.js',
  'prompt.js', 'audio-splitter.js', 'gemini.js', 'documents.js', 'drive.js', 'app.js',
  'docx.js', 'letters.gz', 'manifest.webmanifest', 'icon192.png', 'icon512.png'
];
const immutable = new Set(['docx.js', 'letters.gz', 'icon192.png', 'icon512.png'].map(u => new URL(u, self.registration.scope).href));
const pathsByURL = new Set(paths.map(u => new URL(u, self.registration.scope).href));

self.oninstall = e => {
  self.skipWaiting();
  e.waitUntil(caches.open(cacheName).then(c => c.addAll(paths)));
};

self.onactivate = e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== cacheName).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
};

self.onfetch = e => {
  if (e.request.method !== 'GET' || !pathsByURL.has(e.request.url)) return;
  if (immutable.has(e.request.url)) {
    e.respondWith(caches.open(cacheName).then(async c => (await c.match(e.request)) || fetch(e.request)));
    return;
  }
  e.respondWith(
    caches.open(cacheName).then(async c => {
      try {
        const res = await fetch(e.request, { cache: 'no-cache' });
        if (res.ok) c.put(e.request, res.clone());
        return res;
      } catch {
        return (await c.match(e.request)) || new Response('Offline', { status: 503 });
      }
    })
  );
};
