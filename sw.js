// 离线缓存：静态外壳 network-first，断网时回退缓存；API 请求完全不碰
// v5：旧版本的 fetch 逻辑把每次版本探测（index.html?t=时间戳）都写进了缓存，
// 升版本号让 activate 顺手删掉已被污染的 v4 缓存，把占用的配额还回去。
const VERSION = 'ds-chat-v6';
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
  './js/oss.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.addAll(SHELL))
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

  // 版本探测 URL 是 index.html?t=时间戳（每 60 秒一次，见 app.js 的检查更新），
  // 这种请求如果也写进 Cache Storage，一天约 25MB，长期累积会吃满 origin 配额。
  // 只缓存「同源 + GET + 无 query」的静态壳；带参数的请求、显式 cache: 'no-store'
  // 的请求照常走网络，但不落盘。注意别只按路径判断：缓存键含 query，key 会无限增长。
  const cacheable = !url.search && request.cache !== 'no-store';

  event.respondWith(
    // cache: 'no-cache'：每次跟服务器验证，文件没变回 304 用缓存（快），
    // 文件变了立刻拿到新版本。不加的话 GitHub Pages 的 max-age=600 会让
    // 浏览器直接吐回 10 分钟前的旧 JS，改完代码怎么刷新都是旧行为。
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response && response.status === 200 && cacheable) {
          const copy = response.clone();
          caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((hit) => hit || caches.match('./index.html')))
  );
});
