/* ========================================================
   PCF - sw.js — Service Worker (PWA)
   Arquivos do app: network-first, busca a versão atual e só usa
   o cache sem conexão. Bibliotecas externas (versão fixa no
   endereço): cache primeiro. Os dados do Firestore não passam
   por aqui; a cópia offline deles é do próprio Firebase.
   ======================================================== */
const CACHE_NAME = 'pcf-shell-v10';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './Img/icons/icon-192.png',
  './Img/icons/icon-512.png',
  './Img/icons/favicon-64.png',
  './Img/logo-pcf.png',
  './Img/dino.svg',
  './Img/ssena.svg',
  './Img/mathacs.svg',
  './Img/evanglar.svg',
];

const BIBLIOTECAS = ['https://cdn.jsdelivr.net/npm/', 'https://www.gstatic.com/firebasejs/', 'https://fonts.googleapis.com/css2', 'https://fonts.gstatic.com/s/'];
const ehBiblioteca = (url) => BIBLIOTECAS.some(b => url.startsWith(b));
// Com CORS a resposta pode ser conferida (res.ok) antes de ir para o cache
const buscarBiblioteca = (url) => fetch(url, { mode: 'cors', credentials: 'omit' });

// Scripts e estilos saem do próprio index.html: não há segunda lista de versões para manter
const guardarArquivosDoIndex = async (cache) => {
  const html = await (await cache.match('./index.html')).text();
  const urls = [...html.matchAll(/(?:<script src|<link href|rel="stylesheet" href)="([^"]+)"/g)]
    .map(m => new URL(m[1].replace(/&amp;/g, '&'), self.registration.scope).href);
  await Promise.all(urls.map(async (url) => {
    const res = await (ehBiblioteca(url) ? buscarBiblioteca(url) : fetch(url));
    if (res.ok) await cache.put(url, res);
  }));
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL).then(() => guardarArquivosDoIndex(cache)))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

// Apaga só as versões antigas do PCF: os outros apps do mesmo endereço dividem este armazenamento.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('pcf-') && k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (ehBiblioteca(req.url)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const guardada = await cache.match(req.url);
        if (guardada) return guardada;
        const res = await buscarBiblioteca(req.url).catch(() => fetch(req));
        if (res.ok) cache.put(req.url, res.clone()).catch(() => {});
        return res;
      })
    );
    return;
  }
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then(res => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: req.mode === 'navigate' })
        .then(hit => hit || (req.mode === 'navigate' ? caches.match('./index.html') : undefined))
        .then(hit => hit || Response.error()))
  );
});
