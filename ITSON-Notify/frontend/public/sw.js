// Service Worker para mostrar avisos Web Push en el dispositivo.

// La app vive en /app ("/" es la página de inicio pública). El backend manda
// url: '/notifications', que ya no existe como ruta: todo aviso abre la app.
// Se aceptan /app y /app/ (con o sin query); cualquier otra URL abre /app.
const APP_PATH = '/app'
const isAppPath = (pathname) => pathname === APP_PATH || pathname === APP_PATH + '/'
const appUrl = (url) => (typeof url === 'string' && isAppPath(url.split('?')[0]) ? url : APP_PATH)
self.addEventListener('push', (event) => {
  if (!event.data) return
  const payload = event.data.json()
  const title = payload.title || 'ITSON Notify'
  const options = {
    body: payload.body || '',
    icon: '/favicon.ico',
    tag: payload.tag || 'itson-notify',
    renotify: true,
    data: { url: appUrl(payload.url) },
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const targetUrl = appUrl(event.notification.data?.url)
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // Solo se enfoca una pestaña que ya tenga la app abierta, no el inicio ni las páginas legales.
      for (const client of windowClients) {
        if (isAppPath(new URL(client.url).pathname) && 'focus' in client) return client.focus()
      }
      if (clients.openWindow) return clients.openWindow(targetUrl)
    }),
  )
})