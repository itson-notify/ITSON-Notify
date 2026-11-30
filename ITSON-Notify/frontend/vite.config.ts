import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

// Solo en `npm run dev`, para que las rutas se comporten igual que con el try_files de
// Caddy en Railway: /privacidad y /terminos sirven public/<ruta>.html, y /app (sin barra,
// la URL de FRONTEND_URL) sirve app/index.html como /app/. En el build no hace nada.
const PUBLIC_PAGES = new Set(['/privacidad', '/terminos'])
function publicPagesInDev(): Plugin {
  return {
    name: 'itn-public-pages-dev',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const [pathname, query] = (req.url ?? '').split('?')
        const suffix = query ? `?${query}` : ''
        if (PUBLIC_PAGES.has(pathname)) req.url = `${pathname}.html${suffix}`
        else if (pathname === '/app') req.url = `/app/${suffix}`
        next()
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), publicPagesInDev()],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  server: { port: 5173 },
  // Dos páginas: index.html es el inicio público estático (sin React) y app/index.html
  // la app. Caddy (Railpack) sirve /app y /app/ con try_files {path}/index.html; con
  // app.html, /app/ (barra final, típico en start_url) caería en el inicio.
  build: {
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, 'index.html'),
        app: path.resolve(__dirname, 'app/index.html'),
      },
    },
  },
})
