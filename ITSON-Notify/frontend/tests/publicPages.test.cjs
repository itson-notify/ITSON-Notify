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
  assert.ok(text.includes('[CORREO_DE_CONTACTO]') || /@/.test(text), 'falta el correo de contacto');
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
