# Frontend de ITSON Notify

```bash
npm install
npm run dev     # inicio en http://localhost:5173, app en http://localhost:5173/app
npm test        # node:test, sin navegador
npm run build
```

## Páginas

| Ruta          | Archivo                    | Qué es                                                        |
| ------------- | -------------------------- | ------------------------------------------------------------- |
| `/`           | `index.html`               | Inicio público estático (sin React), con botón «Entrar a la app» |
| `/app`        | `app/index.html`           | La app React (también responde en `/app/`)                    |
| `/privacidad` | `public/privacidad.html`   | Aviso de privacidad (verificación de Google OAuth)            |
| `/terminos`   | `public/terminos.html`     | Términos de uso                                               |

Railway construye con Railpack y sirve `dist/` con Caddy (`try_files {path} {path}.html … /index.html`), así que
`/app` y `/app/` resuelven a `app/index.html`, `/privacidad` y `/terminos` a su `.html` y cualquier otra ruta cae en el inicio. Las páginas públicas
comparten `public/legal.css`: sin scripts, sin seguimiento y sin recursos externos. `tests/publicPages.test.cjs` las revisa.

El backend regresa del login de Google a `FRONTEND_URL`, que debe apuntar a la app: `https://itn-app.cozcatl.dev/app` en
producción y `http://localhost:5173/app` en local.

## Variables

Van en `frontend/.env` (Vite no lee el `.env` de la raíz). Son públicas: quedan en el bundle, así que nunca pongas
secretos aquí, ni la `INTERNAL_API_KEY`.

| Variable           | Uso                                                                                     | Por defecto             |
| ------------------ | --------------------------------------------------------------------------------------- | ----------------------- |
| `VITE_USE_MOCK`    | Con `true`, usa los datos de `src/services/mockData.ts`. Con cualquier otro valor o sin definir, usa el backend | sin definir (backend)   |
| `VITE_BACKEND_URL` | Origen del backend, sin `/auth/google` ni `/api`                                        | `http://localhost:3000` |

Para cambiarlas hay que reiniciar `npm run dev` y volver a generar el build.

## Probar contra el backend real

1. Aplica en Supabase las migraciones hasta `010_notifications_read_at.sql`.
2. Levanta el backend con `GOOGLE_OAUTH_ENABLED=true` y `FRONTEND_URL=http://localhost:5173/app` (ver `backend/README.md`).
3. Crea `frontend/.env` con `VITE_BACKEND_URL=http://localhost:3000` y corre `npm run dev`; abre `http://localhost:5173/app`.
4. Entra con Google por el Onboarding. Sin sesión no se puede pasar de ese paso.
5. Si aún no hay notificaciones, siembra algunas con `npm run seed:dev` en el backend.

Abre el frontend en `localhost`, no en `127.0.0.1`: con un host distinto al del backend, el navegador no envía la cookie de
sesión con `SameSite=Lax`.

Desde ITN-52 el worker consulta a cada alumno que vinculó iVirtual en Ajustes y entrega con su correo de Google, así que
las notificaciones llegan a esa misma cuenta.

## Qué viene de la API y qué sigue simulado

| Viene de la API                                  | Sigue simulado                                          |
| ------------------------------------------------ | ------------------------------------------------------- |
| Sesión de Google                                 | «Revisar ahora» y la hora de la última revisión         |
| Notificaciones y marcar como leídas              | Ajustes (categorías, canales, horario de silencio)      |
| Correo, estado de Classroom y de la cuenta ITSON | Materias para vigilar cupos                             |
|                                                  | Contraseña de ITSON e ID                                |
|                                                  | Nombre y carrera del perfil                             |

Marcar como no leída es solo local, porque el backend no tiene ese endpoint: al recargar vuelve a leída. Lo mismo pasa con
el «Deshacer» de marcar todas.

Hoy todas las notificaciones son de calificaciones, porque es lo único que registra el backend.
