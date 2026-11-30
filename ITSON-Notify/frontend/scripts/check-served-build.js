// Chequeo del build servido como en Railway: `npm run build && npm run check:served`.
//
// Railway construye el frontend con Railpack y sirve dist/ con Caddy usando
//   try_files {path} {path}.html {path}/index.html /index.html
// (plantilla Caddyfile de Railpack para SPAs de Node). Este script levanta un
// servidor HTTP local con esa misma regla sobre dist/ y revisa que cada ruta
// pública responda la página correcta. No reemplaza probar el despliegue real:
// no corre Caddy (por ejemplo, no reproduce redirecciones canónicas).
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist')
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }

const isFile = file => { try { return fs.statSync(file).isFile() } catch { return false } }

// Devuelve el archivo de dist/ que serviría Caddy para `pathname`, o null.
export function resolveLikeRailpack(root, pathname) {
  for (const candidate of [pathname, `${pathname}.html`, `${pathname}/index.html`, '/index.html']) {
    const file = path.join(root, candidate)
    if (file.startsWith(root) && isFile(file)) return file
  }
  return null
}

// [ruta, archivo esperado en dist/, texto que debe aparecer en <title>]
const ROUTES = [
  ['/', 'index.html', 'ITSON Notify · Avisos de tareas y calificaciones'],
  ['/app', 'app/index.html', 'ITSON Notify'],
  ['/app/', 'app/index.html', 'ITSON Notify'],
  ['/app?classroom=auth_success&from=onboarding', 'app/index.html', 'ITSON Notify'],
  ['/app?tareas=ok&from=settings', 'app/index.html', 'ITSON Notify'],
  ['/privacidad', 'privacidad.html', 'Aviso de privacidad · ITSON Notify'],
  ['/terminos', 'terminos.html', 'Términos de uso · ITSON Notify'],
  ['/sw.js', 'sw.js', null],
  ['/legal.css', 'legal.css', null],
  // Rutas desconocidas (y la vieja /notifications) caen en el inicio público, no en la app.
  ['/notifications', 'index.html', 'ITSON Notify · Avisos de tareas y calificaciones'],
]

async function main() {
  if (!isFile(path.join(dist, 'index.html'))) {
    console.error('No hay dist/index.html: corre `npm run build` primero.')
    process.exit(1)
  }
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost')
    const file = resolveLikeRailpack(dist, decodeURIComponent(pathname))
    if (!file) { res.writeHead(404); return res.end() }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'X-Served': path.relative(dist, file) })
    fs.createReadStream(file).pipe(res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const failures = []
  for (const [route, expected, title] of ROUTES) {
    const res = await fetch(base + route)
    const body = await res.text()
    const served = res.headers.get('x-served')
    const gotTitle = body.match(/<title>([^<]*)<\/title>/)?.[1] ?? null
    const ok = res.status === 200 && served === expected && (title === null || gotTitle === title)
      && (expected !== 'app/index.html' || body.includes('<div id="root"></div>'))
    console.log(`${ok ? 'ok  ' : 'FALLA'} ${route} -> ${served ?? res.status}${gotTitle ? ` («${gotTitle}»)` : ''}`)
    if (!ok) failures.push(route)
  }
  server.close()
  if (failures.length) {
    console.error(`\n${failures.length} ruta(s) no responden como en Railway: ${failures.join(', ')}`)
    process.exit(1)
  }
  console.log(`\nLas ${ROUTES.length} rutas responden como en Railway.`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
