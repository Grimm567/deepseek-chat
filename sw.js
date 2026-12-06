// 离线缓存：静态外壳 network-first，断网时回退缓存；API 请求完全不碰
const VERSION = 'ds-chat-v5';
const SHELL = [
  './',
  './index.html',
  './css/app.css',
  './js/app.js',
  './js/api.js',
  './js/db.js',
  './js/markdown.js',
  './js/backup.js',
  './js/sync.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      // cache: 'reload' 让每个文件都绕过 HTTP 缓存重新下载，
      // 否则新 SW 安装时可能把浏览器缓存里的旧 JS 又存进来
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;   // API 与第三方不缓存

  event.respondWith(
    // cache: 'no-cache'：每次跟服务器验证，文件没变回 304 用缓存（快），
    // 文件变了立刻拿到新版本。不加的话 GitHub Pages 的 max-age=600 会让
    // 浏览器直接吐回 10 分钟前的旧 JS，改完代码怎么刷新都是旧行为。
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response && response.status === 200) {
          const copy = response.clone();
          caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((hit) => hit || caches.match('./index.html')))
  );
});
