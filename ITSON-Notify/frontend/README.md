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

Para revisar el build como lo sirve Railway (mismo `try_files`, sin Caddy real):

```bash
npm run build && npm run check:served
```

El CI lo corre después del build.

## Despliegue coordinado y rollback

Mover la app a `/app` toca dos servicios de Railway: el frontend (código) y el backend (variable `FRONTEND_URL`). El
backend usa `FRONTEND_URL` para regresar del login de Google y del permiso de tareas, y su **origen** para CORS y para
aceptar escrituras; el origen no cambia (`https://itn-app.cozcatl.dev`), solo la ruta.

**Despliegue**, en este orden y seguido:

1. Desplegar el frontend nuevo (inicio en `/`, app en `/app`). Comprobar en una ventana privada que `/`, `/app`,
   `/privacidad` y `/terminos` abren sin pedir sesión.
2. En el servicio `backend`, cambiar `FRONTEND_URL` a `https://itn-app.cozcatl.dev/app` (sin `/` final) y desplegar el
   cambio.
3. Entrar con Google desde `/app` y confirmar que el regreso llega a `/app?classroom=auth_success…` y no al inicio.

Entre el paso 1 y el 2, quien entre con Google regresa al inicio (`/?classroom=…`) con la sesión ya iniciada y tiene que
tocar «Entrar a la app»: funciona, pero por eso el paso 2 va justo después.

**Rollback**, en orden inverso y seguido:

1. En el servicio `backend`, volver `FRONTEND_URL` a `https://itn-app.cozcatl.dev` (sin `/app`) y desplegar el cambio.
2. Desplegar el frontend anterior (la app en `/`): volver a desplegar el deployment previo desde Railway o revertir el
   cambio en `main`.

Si solo se revierte el frontend y `FRONTEND_URL` sigue terminando en `/app`, el login regresa a `/app`, que el frontend
anterior no tiene: Railway responde con su `index.html` (la app) por el fallback, pero no se probó así; por eso
`FRONTEND_URL` se revierte primero.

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
