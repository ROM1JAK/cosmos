/* Service worker Cosmos : rend le site installable et affiche les notifications.
   Volontairement minimal : réseau d'abord (toujours la dernière version du site),
   le cache ne sert que de secours hors ligne, et seulement pour les fichiers du site. */
const CACHE_NAME = 'cosmos-shell-v2';
const MAX_ENTRIES = 40;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key)));
        await self.clients.claim();
    })());
});

async function trimCache(cache) {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - MAX_ENTRIES; i++) await cache.delete(keys[i]);
}

self.addEventListener('fetch', event => {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    // Seulement les fichiers de ce site (pas l'API, pas socket.io, pas les CDN)
    if (url.origin !== self.location.origin) return;
    event.respondWith((async () => {
        try {
            const response = await fetch(request);
            if (response.ok && response.type === 'basic') {
                const cache = await caches.open(CACHE_NAME);
                await cache.put(request, response.clone());
                trimCache(cache);
            }
            return response;
        } catch (error) {
            const cached = await caches.match(request, { ignoreSearch: request.mode === 'navigate' });
            if (cached) return cached;
            if (request.mode === 'navigate') {
                const shell = await caches.match('./index.html');
                if (shell) return shell;
            }
            throw error;
        }
    })());
});

// Clic sur une notification : ramène l'onglet Cosmos au premier plan et ouvre la bonne conversation
self.addEventListener('notificationclick', event => {
    event.notification.close();
    const data = event.notification.data || {};
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const client = windows.find(item => item.url.startsWith(self.registration.scope)) || windows[0];
        if (client) {
            await client.focus();
            client.postMessage({ type: 'cosmos-notification-click', data });
            return;
        }
        await self.clients.openWindow(data.url || './index.html');
    })());
});
