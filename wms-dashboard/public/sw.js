// 09/12/2026: o WMS abre só pelo Boxer Operações. Este service worker se desinstala e limpa o cache,
// para o app instalado (PWA) não continuar abrindo a versão antiga guardada no aparelho.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (evento) => {
    evento.waitUntil((async () => {
        for (const k of await caches.keys()) await caches.delete(k);
        await self.registration.unregister();
        for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url);
    })());
});
