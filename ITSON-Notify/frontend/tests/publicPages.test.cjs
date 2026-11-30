// Páginas públicas para la verificación de Google OAuth: inicio (/), privacidad y términos.
// Revisa el HTML fuente; `npm run build` en CI confirma que Vite las emite a dist/.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const PAGES = {
  inicio: 'index.html',
  privacidad: 'public/privacidad.html',
  terminos: 'public/terminos.html',
};
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const hrefs = html => [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/gi)].map(m => m[1]);

for (const [name, file] of Object.entries(PAGES)) {
  test(`${name}: existe, está en español y tiene título`, () => {
    assert.ok(fs.existsSync(path.join(root, file)), `falta ${file}`);
    const html = read(file);
    assert.match(html, /<html lang="es">/);
    const title = html.match(/<title>([^<]*)<\/title>/);
    assert.ok(title && title[1].trim().length > 0, `${file} sin <title>`);
    assert.match(html, /<h1>[^<]+<\/h1>/);
  });

  test(`${name}: sin scripts ni recursos externos`, () => {
    const html = read(file);
    assert.doesNotMatch(html, /<script\b/i, 'no debe llevar scripts');
    assert.doesNotMatch(html, /<iframe\b|<img\b[^>]*\bsrc="https?:/i);
    // Solo se cargan recursos del mismo origen (los <a> a sitios externos sí se permiten).
    for (const m of html.matchAll(/<(link|script|img|source)\b[^>]*\b(?:href|src)="([^"]*)"/gi)) {
      assert.match(m[2], /^\/(?!\/)/, `${file} carga un recurso externo: ${m[2]}`);
    }
  });
}

test('el inicio enlaza a privacidad, términos y la app', () => {
  const links = hrefs(read(PAGES.inicio));
  for (const href of ['/privacidad', '/terminos', '/app']) assert.ok(links.includes(href), `el inicio no enlaza a ${href}`);
});

test('privacidad incluye la declaración de Uso Limitado y el contacto', () => {
  const text = read(PAGES.privacidad).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  assert.ok(text.includes('El uso que ITSON Notify hace de la información recibida de las APIs de Google cumple con la '
    + 'Política de Datos de Usuario de los Servicios de API de Google, incluidos los requisitos de Uso Limitado.'));
});

const CONTACT = 'itsonnotify@gmail.com';
const textOf = file => read(file).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');

test('privacidad y términos usan solo el correo de contacto del proyecto', () => {
  for (const file of [PAGES.privacidad, PAGES.terminos]) {
    const html = read(file);
    assert.ok(hrefs(html).includes(`mailto:${CONTACT}`), `${file} sin mailto:${CONTACT}`);
    const correos = new Set(html.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g));
    assert.deepEqual([...correos], [CONTACT], `${file} tiene otros correos: ${[...correos]}`);
  }
});

test('privacidad: refresh token cifrado, eliminación por correo y respaldos', () => {
  const text = textOf(PAGES.privacidad);
  assert.match(text, /token de actualización\*? ?\(refresh token\), cifrado/);
  assert.match(text, /el token de acceso se usa en ese momento y no se guarda/);
  assert.ok(text.includes(`solicítalo por correo a ${CONTACT} y el equipo de ITSON Notify atenderá tu solicitud`));
  assert.match(text, /copias de seguridad de la base de datos pueden conservar tus datos hasta que expiren/);
  assert.match(text, /Si borrar la suscripción falla, la sesión se cierra igual/);
});

test('privacidad: desactivar tareas describe solo lo que hace la 018 (sin la cancelación de la 019)', () => {
  const text = textOf(PAGES.privacidad);
  assert.match(text, /borra tus tareas guardadas, sus entregas \(estado de entrega y calificación\) y sus eventos de tarea nueva/);
  // La 019 (cancelación de avisos pendientes por trigger) no está aplicada en producción.
  assert.doesNotMatch(text, /se cancelan|historial de los ya enviados|trigger|019/i);
});

test('las páginas no prometen seguridad absoluta ni avisos de tareas nuevas', () => {
  for (const file of Object.values(PAGES)) {
    const text = textOf(file);
    assert.doesNotMatch(text, /\b(100 ?%|totalmente segur|completamente segur|por completo|garantizamos la seguridad|siempre seguro)/i, file);
    assert.doesNotMatch(text, /avis\w+ [^.]*cuando hay una tarea nueva/i, file);
  }
  assert.match(textOf(PAGES.privacidad), /El aviso automático de tareas nuevas de Classroom todavía no está activo/);
});

test('términos aclara que no hay afiliación con ITSON ni Google', () => {
  const text = read(PAGES.terminos).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  assert.match(text, /no está afiliado, patrocinado ni respaldado por el Instituto Tecnológico de Sonora \(ITSON\) ni por Google/);
});

test('la app React vive en app/index.html y Vite construye las dos páginas', () => {
  const app = read('app/index.html');
  assert.match(app, /<div id="root"><\/div>/);
  assert.match(app, /src="\/src\/main\.tsx"/);
  const vite = read('vite.config.ts');
  assert.match(vite, /index: path\.resolve\(__dirname, 'index\.html'\)/);
  assert.match(vite, /app: path\.resolve\(__dirname, 'app\/index\.html'\)/);
});
