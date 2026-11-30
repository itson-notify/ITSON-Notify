// sw.js con la app en /app: los avisos abren la app (no el inicio público) y el
// Service Worker no intercepta peticiones, así que no toca /privacidad ni /terminos.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');

function loadWorker({ windows = [] } = {}) {
  const listeners = {};
  const shown = [];
  const opened = [];
  const focused = [];
  const clients = windows.map(url => ({ url, focus() { focused.push(url); return Promise.resolve(this); } }));
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    registration: { showNotification: (title, options) => { shown.push({ title, options }); return Promise.resolve(); } },
  };
  const context = {
    self, URL,
    clients: {
      matchAll: async () => clients,
      openWindow: async url => { opened.push(url); },
    },
  };
  vm.runInNewContext(source, context);
  const dispatch = async (type, event) => {
    let pending;
    listeners[type]({ ...event, waitUntil: p => { pending = p; } });
    await pending;
  };
  return { listeners, shown, opened, focused, dispatch };
}

const pushEvent = payload => ({ data: { json: () => payload } });
const clickEvent = url => ({ notification: { data: { url }, close() {} } });

test('no registra fetch: no intercepta /, /privacidad ni /terminos', () => {
  const { listeners } = loadWorker();
  assert.deepEqual(Object.keys(listeners).sort(), ['notificationclick', 'push']);
  assert.doesNotMatch(source, /caches\.|index\.html/);
});

test('un aviso con url /notifications (la que manda el backend) abre /app', async () => {
  const { shown, dispatch } = loadWorker();
  await dispatch('push', pushEvent({ title: 'Nueva tarea', body: 'x', url: '/notifications' }));
  assert.equal(shown[0].options.data.url, '/app');
  await dispatch('push', pushEvent({ title: 'Sin url' }));
  assert.equal(shown[1].options.data.url, '/app');
});

test('conserva /app, /app/ y su query; cualquier otra ruta va a /app', async () => {
  const { shown, dispatch } = loadWorker();
  for (const url of ['/app', '/app/', '/app?from=push', '/', '/privacidad', 'https://otro.test/app', '/application']) {
    await dispatch('push', pushEvent({ url }));
  }
  assert.deepEqual(shown.map(s => s.options.data.url),
    ['/app', '/app/', '/app?from=push', '/app', '/app', '/app', '/app']);
});

test('al tocar el aviso enfoca una pestaña de la app, no la del inicio ni la de privacidad', async () => {
  const w = loadWorker({ windows: ['https://itn-app.cozcatl.dev/', 'https://itn-app.cozcatl.dev/privacidad', 'https://itn-app.cozcatl.dev/app?x=1'] });
  await w.dispatch('notificationclick', clickEvent('/app'));
  assert.deepEqual(w.focused, ['https://itn-app.cozcatl.dev/app?x=1']);
  assert.deepEqual(w.opened, []);
});

test('si solo está abierto el inicio, abre una ventana nueva en /app', async () => {
  const w = loadWorker({ windows: ['https://itn-app.cozcatl.dev/'] });
  await w.dispatch('notificationclick', clickEvent('/notifications'));
  assert.deepEqual(w.focused, []);
  assert.deepEqual(w.opened, ['/app']);
});

test('la app registra /sw.js con el scope por omisión (/), que cubre /app', () => {
  const push = fs.readFileSync(path.join(__dirname, '../src/services/pushNotifications.ts'), 'utf8');
  assert.match(push, /serviceWorker\.register\('\/sw\.js'\)/);
  assert.doesNotMatch(push, /scope:/);
});
