/* Captastic offline helper. It keeps a copy of the app's own files (pages, script, style, fonts, icons)
   so Captastic opens instantly and still shows the last known prices without a connection.
   It never stores or sends anything about you, and it leaves the rest of the site alone. */
var CACHE = 'captastic-v3';
var APP = ['/captastic', '/watchlist', '/portfolio', '/captastic.css', '/captastic.js', '/captastic-v2.webmanifest',
  '/captastic-icon-v2-192.png', '/captastic-touch-v2.png', '/fonts/archivo.woff2', '/fonts/dm-mono-400.woff2', '/fonts/dm-mono-500.woff2',
  '/fonts/hanken-grotesk-400.woff2', '/fonts/hanken-grotesk-500.woff2', '/fonts/hanken-grotesk-600.woff2', '/fonts/hanken-grotesk-700.woff2'];
self.addEventListener('install', function(e){
  e.waitUntil(caches.open(CACHE).then(function(c){ return c.addAll(APP).catch(function(){}); }).then(function(){ return self.skipWaiting(); }));
});
self.addEventListener('activate', function(e){
  e.waitUntil(caches.keys().then(function(ks){ return Promise.all(ks.filter(function(k){ return k.indexOf('captastic-') === 0 && k !== CACHE; }).map(function(k){ return caches.delete(k); })); }).then(function(){ return self.clients.claim(); }));
});
function mine(url){
  if(url.origin !== self.location.origin) return null;
  var p = url.pathname.replace(/\.html$/, '');
  if(p === '/captastic' || p === '/watchlist' || p === '/portfolio') return p;
  if(p === '/captastic.css' || p === '/captastic.js' || p.indexOf('/fonts/') === 0 || p.indexOf('/captastic-') === 0) return p;
  return null;
}
self.addEventListener('fetch', function(e){
  if(e.request.method !== 'GET') return;
  var url = new URL(e.request.url), key = mine(url);
  if(!key) return;   // everything else (other pages, price data) goes straight to the network
  // network first, so updates show at once; the saved copy is used when offline
  e.respondWith(fetch(e.request).then(function(r){
    if(r && r.ok && r.type === 'basic'){ var copy = r.clone(); caches.open(CACHE).then(function(c){ c.put(key, copy); }); }
    return r;
  }).catch(function(){ return caches.match(key).then(function(m){ return m || caches.match('/captastic'); }); }));
});
