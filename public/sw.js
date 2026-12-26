// Shows notifications when the site is closed. It stores nothing.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => { let d = {}; try { d = e.data.json(); } catch {} e.waitUntil(self.registration.showNotification(d.title || 'Livecrest', { body: d.body || '', icon: 'img/mark-192.png', badge: 'img/badge-96.png', tag: d.link || undefined, data: /^[\w-]*$/.test(d.link || '') ? d.link : '' })); });
self.addEventListener('notificationclick', e => { e.notification.close(); const u = new URL('./#' + (e.notification.data || 'alerts'), self.location).href; e.waitUntil(self.clients.matchAll({ type: 'window' }).then(w => w.length ? w[0].focus().then(c => c.navigate(u)) : self.clients.openWindow(u))); });
