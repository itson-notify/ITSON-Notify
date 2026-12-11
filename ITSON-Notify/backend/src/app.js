// ITN-27 - App de Express, separada del arranque (server.js) para probarla con
// supertest. Las dependencias (config, cliente de Supabase, logger, canales de
// notificación) se inyectan: las pruebas usan un Supabase simulado. Sin
// `channels`, se arman con `buildChannels`.
const express = require("express");
const { requireApiKey } = require("./middleware/apiKey");
const { createLogger } = require("./utils/logger");
const { gradeSnapshotsRouter } = require("./routes/gradeSnapshots");
const { credentialsRouter } = require("./routes/credentials");
const { classroomInternalRouter } = require("./routes/classroomInternal");
const { itsonProfilesInternalRouter } = require("./routes/itsonProfilesInternal");
const { calendarInternalRouter } = require("./routes/calendarInternal");
const { authGoogleRouter, getGoogleSession, sessionHash } = require("./routes/authGoogle");
const { studentApiRouter } = require("./routes/studentApi");
const { buildChannels } = require("./services/notificationChannels");
const { createNotificationRepository } = require("./repositories/notificationRepository");
const { credentialCryptoFromConfig } = require("./services/credentialCrypto");

// Solo el origen exacto del frontend, con cookies.
function frontendCors(config, methods) {
  return (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", new URL(config.frontendUrl || "http://localhost:5173").origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", methods);
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  };
}

function createApp({
  config,
  supabase,
  logger = createLogger(),
  now = () => Date.now(),
  channels,
  // ITN-51 - Puerto de ITN-52 para cambiar usuario y contraseña de iVirtual por un
  // token. Sin él, PUT /api/credentials/ivirtual responde 501.
  exchangeToken,
  linkLimiter,
  // ITN-55 - Límite de PUT /api/itson-profile (inyectable en pruebas).
  itsonProfileLimiter,
  classroomFetch,
  classroomTransports,
  classroomDeliveryRepo,
}) {
  if (!config?.internalApiKey) throw new Error("createApp requiere config.internalApiKey");
  if (!config?.credentialsEncryptionKey) throw new Error("createApp requiere config.credentialsEncryptionKey");
  if (!supabase) throw new Error("createApp requiere un cliente de Supabase");

  const notificationRepo = createNotificationRepository(supabase);
  const activeChannels =
    channels ??
    buildChannels({
      env: {
        VAPID_PUBLIC_KEY: config.vapidPublicKey,
        VAPID_PRIVATE_KEY: config.vapidPrivateKey,
        VAPID_SUBJECT: config.vapidSubject,
      },
      logger,
      pushRepo: notificationRepo,
      emailRepo: notificationRepo,
    });

  const app = express();
  app.disable("x-powered-by");

  const frontendOrigin = new URL(config.frontendUrl || "http://localhost:5173").origin;
  const credentialCrypto = credentialCryptoFromConfig(config);

  // ITN-55 - Perfiles ITSON para la fase de la API REST del worker. Solo lectura y
  // con credencial propia (ITSON_PROFILES_API_KEY, distinta de INTERNAL_API_KEY),
  // por eso se monta antes del middleware general de /internal.
  app.use(
    "/internal/itson-profiles",
    itsonProfilesInternalRouter({
      supabase,
      logger,
      now,
      credentialCrypto,
      apiKey: config.itsonProfilesApiKey,
      internalApiKey: config.internalApiKey,
    }),
  );

  // Sin autenticación y sin revelar configuración ni estado de dependencias.
  app.get("/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Rutas del worker. La llave se revisa ANTES de parsear el body.
  app.use("/internal", requireApiKey(config.internalApiKey), express.json({ limit: "1mb" }));
  app.use(
    "/internal/classroom",
    classroomInternalRouter({
      config,
      supabase,
      classroomFetch,
      channels: activeChannels,
      classroomTransports,
      classroomDeliveryRepo,
      logger,
      now,
    }),
  );
  app.use("/internal/grade-snapshots", gradeSnapshotsRouter({ supabase, logger, now, channels: activeChannels }));
  app.use(
    "/internal/credentials",
    credentialsRouter({ supabase, logger, now, credentialCrypto }),
  );
  // ITN-60 - Calendario académico público de ITSON que manda el worker.
  app.use("/internal/calendar-events", calendarInternalRouter({ supabase, logger, now }));

  // Autenticación y autorización con Google Classroom (ITN-41)
  app.use(
    "/auth/google",
    frontendCors(config, "GET, POST, DELETE, OPTIONS"),
    authGoogleRouter({ config, supabase, logger, now }),
  );

  // Lecturas del alumno con sesión de Google (ITN-53) y vinculación de iVirtual (ITN-51)
  app.use(
    "/api",
    frontendCors(config, "GET, POST, PUT, DELETE, OPTIONS"),
    studentApiRouter({ config, supabase, now, logger, credentialCrypto, exchangeToken, linkLimiter, itsonProfileLimiter, classroomFetch }),
  );

  // Suscripciones Web Push del navegador móvil
  app.use("/push", frontendCors(config, "GET, POST, DELETE, OPTIONS"), express.json({ limit: "64kb" }));

  // Push es opcional: sin configuración VAPID válida, la llave pública y el alta
  // de suscripción responden 503 controlado (sin 500 ni stack). El DELETE sigue
  // funcionando: borrar una suscripción no necesita llaves VAPID.
  // config.pushEnabled lo fija loadConfig; las configs armadas a mano (pruebas)
  // sin ese campo caen al criterio anterior: hay llave pública.
  const pushEnabled = (config.pushEnabled ?? true) && Boolean(config.vapidPublicKey);
  const requirePush = (req, res, next) => {
    if (!pushEnabled) return res.status(503).json({ error: "push_no_disponible" });
    next();
  };

  // Borrado compensatorio del alta: solo la fila que escribió esta sesión
  // (user_id + endpoint + session_id). Si otra sesión ya reasignó el endpoint,
  // no la toca. Un fallo se registra solo con error_code: nunca endpoint, correo
  // ni user_id. No relanza: la respuesta ya es un error.
  // Devuelve cuántas filas borró, o null si falló.
  async function compensatePushSubscription(userId, sessionId, endpoint) {
    try {
      const removed = await notificationRepo.deleteSessionEndpointPushSubscription(userId, sessionId, endpoint);
      logger.info("push_subscription_compensated", { step: "subscribe", count: removed });
      return removed;
    } catch (err) {
      logger.warn("push_subscription_compensation_failed", { error_code: err?.code ?? null, step: "subscribe" });
      return null;
    }
  }

  app.get("/push/vapid-public-key", requirePush, (req, res) => {
    res.json({ publicKey: config.vapidPublicKey });
  });

  app.post("/push/subscriptions", requirePush, async (req, res, next) => {
    if (req.get("origin") !== frontendOrigin) {
      return res.status(403).json({ error: "origen_no_permitido" });
    }
    try {
      const session = await getGoogleSession(req, { config, supabase, now });
      if (!session) return res.status(401).json({ error: "no_autenticado" });

      const { userId: bodyUserId, subscription } = req.body ?? {};
      if (bodyUserId !== undefined && bodyUserId !== session.userId) {
        return res.status(403).json({ error: "no_autorizado" });
      }

      const endpoint = subscription?.endpoint;
      const p256dh = subscription?.keys?.p256dh;
      const auth = subscription?.keys?.auth;
      if (!endpoint || !p256dh || !auth) {
        return res.status(400).json({ error: "suscripcion_invalida" });
      }

      const sessionId = sessionHash(session.sessionId);
      const result = await notificationRepo.claimPushSubscription({
        userId: session.userId,
        sessionId,
        sessionCreatedAt: session.createdAt ?? null,
        endpoint,
        p256dh,
        auth,
        userAgent: req.headers["user-agent"] ?? null,
      });
      // Escenario B: el endpoint ya es de una sesión más nueva (este navegador volvió
      // a entrar). No se escribe nada y se responde 2xx: el frontend da de baja el
      // navegador ante cualquier error, y eso mataría la suscripción nueva.
      if (result.status === "superseded") {
        logger.info("push_subscription_superseded", { step: "subscribe" });
        return res.status(200).json({ status: "superseded" });
      }
      if (result.status === "conflict") {
        logger.warn("push_subscription_conflict", { step: "subscribe" });
        return res.status(409).json({ error: "suscripcion_en_conflicto" });
      }

      // Re-chequeo tras el upsert: cierra la carrera con Desconectar y con el logout.
      // Cada paso es una sentencia atómica en Postgres. Alta: S1 lee sesión, S2 upsert,
      // S3 vuelve a leer. Desconectar: P1 barre Push, R borra autorización y
      // sesiones, P2 vuelve a barrer Push. Casos:
      //   - S1 después de R: 401, no hay upsert.
      //   - S2 antes de P2: P2 borra la fila (todas las del alumno).
      //   - S2 después de P2: entonces S3 > S2 > P2 > R, S3 ve la sesión borrada y
      //     el alta borra su propia fila.
      // Queda huérfana solo si falla P2 o el borrado compensatorio, y ambos se
      // registran. Supone lecturas sobre el primario (sin réplicas atrasadas).
      let stillValid = false;
      try {
        stillValid = Boolean(await getGoogleSession(req, { config, supabase, now }));
      } catch (err) {
        await compensatePushSubscription(session.userId, sessionId, endpoint);
        throw err;
      }
      if (!stillValid) {
        const removed = await compensatePushSubscription(session.userId, sessionId, endpoint);
        // Si no había nada mío que borrar porque otra sesión ya reasignó el endpoint,
        // no se responde error (el frontend daría de baja el navegador del dueño nuevo).
        if (removed === 0) {
          const owner = await notificationRepo.getEndpointOwner(endpoint).catch(() => null);
          if (owner && owner.sessionId !== sessionId) return res.status(200).json({ status: "superseded" });
        }
        return res.status(401).json({ error: "no_autenticado" });
      }
      res.status(201).json({ status: "subscribed" });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/push/subscriptions", async (req, res, next) => {
    if (req.get("origin") !== frontendOrigin) {
      return res.status(403).json({ error: "origen_no_permitido" });
    }
    try {
      const session = await getGoogleSession(req, { config, supabase, now });
      if (!session) return res.status(401).json({ error: "no_autenticado" });

      const { userId: bodyUserId, endpoint } = req.body ?? {};
      if (bodyUserId !== undefined && bodyUserId !== session.userId) {
        return res.status(403).json({ error: "no_autorizado" });
      }
      if (!endpoint) return res.status(400).json({ error: "datos_incompletos" });

      const result = await notificationRepo.deletePushSubscription(session.userId, endpoint);
      if (result?.forbidden) {
        return res.status(403).json({ error: "no_autorizado" });
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  app.use((req, res) => {
    res.status(404).json({ error: "no_encontrado" });
  });

  // Errores no controlados. Nunca se devuelve ni se loguea err.message ni err.body:
  // pueden traer fragmentos del body (JSON mal formado, con la contraseña de
  // ITN-51) o mensajes de Supabase.
  app.use((err, req, res, next) => {
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "cuerpo_invalido" });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "cuerpo_demasiado_grande" });
    }
    logger.error("error_no_controlado", { error_code: err?.code ?? null });
    return res.status(500).json({ error: "error_interno" });
  });

  return app;
}

module.exports = { createApp };
