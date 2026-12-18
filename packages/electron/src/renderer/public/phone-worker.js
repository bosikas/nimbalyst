// Never store authenticated pages, access tokens, extension code or API responses.
self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('Nimbalyst', {
    body: 'Something needs your attention.',
    tag: 'attention',
    renotify: true,
    icon: '/phone-192.png',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find(client => new URL(client.url).pathname === '/');
    return app ? app.focus() : self.clients.openWindow('/');
  })());
});
