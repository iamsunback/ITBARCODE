const prefix = 'itbarcode-' + self.registration.scope;
const version = prefix + '-4.1.0';
const files = ['./','./index.html','./app.js',
    'https://cdnjs.cloudflare.com/ajax/libs/PapaParse/5.4.1/papaparse.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'
].map(path => new URL(path,self.registration.scope).href);

self.addEventListener('install', event => event.waitUntil(
    caches.open(version).then(cache => cache.addAll(files))
));
self.addEventListener('activate', event => event.waitUntil((async () => {
    for (const key of await caches.keys())
        if (key.startsWith(prefix + '-') && key !== version) await caches.delete(key);
    await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    url.search = '';
    if (event.request.method !== 'GET' || !files.includes(url.href)) return;
    event.respondWith(caches.open(version).then(async cache =>
        await cache.match(url.href) || fetch(event.request)));
});
