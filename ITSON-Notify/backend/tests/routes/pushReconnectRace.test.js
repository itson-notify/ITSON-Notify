// Escenarios A y B de la revisión de Julián, con intercalados deterministas
// (db.pauseAt) y sin timers. Datos inventados.
//   A: el alumno reconecta mientras Desconectar está en curso. La sesión y la
//      suscripción nuevas deben sobrevivir; las anteriores, borrarse.
//   B: un alta de una sesión vieja llega tarde, cuando el mismo endpoint ya es de
//      una sesión más nueva. La suscripción nueva debe sobrevivir.
const { describe, test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const crypto = require("crypto");
const webPush = require("web-push");
const { createApp } = require("../../src/app");
const { createFakeSupabase } = require("../helpers/fakeSupabase");
const { encrypt } = require("../../src/utils/secureToken");
const { createLogger } = require("../../src/utils/logger");
const { webPushChannel } = require("../../src/services/notificationChannels");
const { createClassroomWebPushTransport } = require("../../src/services/classroomDeliveryService");
const { createNotificationRepository } = require("../../src/repositories/notificationRepository");

const vapidKeys = webPush.generateVAPIDKeys();
const FRONTEND = "http://localhost:5173";
const EMAIL = "alumno@potros.itson.edu.mx";
const EMAIL_B = "otra@potros.itson.edu.mx";
const GOOGLE_ID = "g-reconexion";
const VIEJO = "https://fcm.test/viejo";
const NUEVO = "https://fcm.test/nuevo";
const COMPARTIDO = "https://fcm.test/navegador";

const hash = (id) => crypto.createHash("sha256").update(id).digest("hex");
const hace = (min) => new Date(Date.now() - min * 60_000).toISOString();

describe("Escenarios A y B: reconexión durante Desconectar y alta vieja tardía", () => {
  let app, db, secret, userId, otroUserId, pushRepo, logs;

  function sesion({ uid = userId, googleId = GOOGLE_ID, createdAt = hace(30) } = {}) {
    const sessionId = crypto.randomBytes(16).toString("hex");
    const exp = Date.now() + 60 * 60 * 1000;
    db.tables.google_app_sessions.push({
      id: hash(sessionId), user_id: uid, google_id: googleId,
      expires_at: new Date(exp).toISOString(), revoked_at: null, created_at: createdAt,
    });
    const token = encrypt({ userId: uid, googleId, sessionId, exp }, secret, "google-session");
    return { cookie: `itn41_google_session=${token}`, hash: hash(sessionId) };
  }

  // Lo que hace el callback de OAuth al reconectar: actualiza la autorización
  // (updated_at nuevo) y crea una sesión nueva.
  function reconectar() {
    const auth = db.tables.google_authorizations.find((a) => a.user_id === userId);
    if (auth) auth.updated_at = new Date().toISOString();
    else db.tables.google_authorizations.push({ user_id: userId, google_id: GOOGLE_ID, email: EMAIL, scope: "classroom", refresh_token: "cifrado-nuevo", updated_at: new Date().toISOString() });
    return sesion({ createdAt: new Date().toISOString() });
  }

  const suscribir = (cookie, endpoint, p = "nuevo") => request(app).post("/push/subscriptions")
    .set("Origin", FRONTEND).set("Cookie", cookie)
    .send({ subscription: { endpoint, keys: { p256dh: `p-${p}`, auth: `a-${p}` } } })
    .then((r) => r);
  const desconectar = (cookie) => request(app).delete("/auth/google/session")
    .set("Origin", FRONTEND).set("Cookie", cookie).then((r) => r);
  const logout = (cookie) => request(app).post("/auth/google/logout")
    .set("Origin", FRONTEND).set("Cookie", cookie).then((r) => r);

  const endpointsDe = (uid) => db.tables.push_subscriptions.filter((s) => s.user_id === uid).map((s) => s.endpoint).sort();
  const sesionesDe = (uid) => db.tables.google_app_sessions.filter((s) => s.user_id === uid).map((s) => s.id).sort();
  const fila = (endpoint) => db.tables.push_subscriptions.find((s) => s.endpoint === endpoint);

  async function ambosCanales(uid) {
    const proveedor = [];
    const webpushImpl = { setVapidDetails: () => {}, sendNotification: async (sub) => { proveedor.push(sub.endpoint); } };
    await webPushChannel({ vapidPublicKey: vapidKeys.publicKey, vapidPrivateKey: vapidKeys.privateKey, pushRepo, webpushImpl })
      .send({ subject: "ITSON Notify", text: "Cálculo: 90 a 95." }, { userId: uid, gradeChangeId: "gc-ab" })
      .catch(() => {});
    await createClassroomWebPushTransport({ vapidPublicKey: vapidKeys.publicKey, vapidPrivateKey: vapidKeys.privateKey, pushRepo, webpushImpl })
      .send({ subject: "Tarea nueva", text: "IA" }, { user_id: uid, event_id: "ev-ab" });
    return proveedor;
  }

  beforeEach(() => {
    db = createFakeSupabase();
    secret = crypto.randomBytes(32).toString("hex");
    userId = crypto.randomUUID();
    otroUserId = crypto.randomUUID();
    logs = [];
    db.tables.app_users.push({ id: userId, email: EMAIL }, { id: otroUserId, email: EMAIL_B });
    db.tables.google_authorizations.push(
      { user_id: userId, google_id: GOOGLE_ID, email: EMAIL, scope: "classroom", refresh_token: "cifrado", updated_at: hace(60) },
      { user_id: otroUserId, google_id: "g-otra", email: EMAIL_B, scope: "classroom", refresh_token: "cifrado", updated_at: hace(60) },
    );
    pushRepo = createNotificationRepository(db.client);
    app = createApp({
      config: {
        internalApiKey: "k".repeat(32),
        credentialsEncryptionKey: crypto.randomBytes(32),
        googleAuthSecret: secret,
        frontendUrl: FRONTEND,
        vapidPublicKey: vapidKeys.publicKey,
        vapidPrivateKey: vapidKeys.privateKey,
      },
      supabase: db.client,
      logger: createLogger((line) => logs.push(line)),
    });
  });

  describe("A: reconexión concurrente durante Desconectar", () => {
    async function prepararViejo() {
      const vieja = sesion();
      assert.equal((await suscribir(vieja.cookie, VIEJO, "viejo")).status, 201);
      return vieja;
    }

    test("A1: reconecta y se suscribe justo antes de borrar la autorización: lo nuevo sobrevive, lo viejo se borra", async () => {
      const vieja = await prepararViejo();
      const borrarAuth = db.pauseAt("google_authorizations", "delete");
      const baja = desconectar(vieja.cookie);
      await borrarAuth.reached;

      const nueva = reconectar();
      assert.equal((await suscribir(nueva.cookie, NUEVO)).status, 201);

      borrarAuth.release();
      assert.equal((await baja).status, 204);
      assert.deepEqual(sesionesDe(userId), [nueva.hash]);
      assert.deepEqual(endpointsDe(userId), [NUEVO]);
      assert.equal(fila(NUEVO).session_id, nueva.hash);
      assert.equal(db.tables.google_authorizations.some((a) => a.user_id === userId), true);
      assert.deepEqual(await ambosCanales(userId), [NUEVO, NUEVO]);
    });

    test("A2: reconecta y se suscribe antes del barrido previo: el barrido no toca lo nuevo", async () => {
      const vieja = await prepararViejo();
      const barridoPrevio = db.pauseAt("push_subscriptions", "delete");
      const baja = desconectar(vieja.cookie);
      await barridoPrevio.reached;

      const nueva = reconectar();
      assert.equal((await suscribir(nueva.cookie, NUEVO)).status, 201);

      barridoPrevio.release();
      assert.equal((await baja).status, 204);
      assert.deepEqual(sesionesDe(userId), [nueva.hash]);
      assert.deepEqual(endpointsDe(userId), [NUEVO]);
      assert.deepEqual(await ambosCanales(userId), [NUEVO, NUEVO]);
    });

    test("A3: reconecta antes de borrar las sesiones (la autorización vieja ya se borró): la sesión nueva sobrevive", async () => {
      const vieja = await prepararViejo();
      const borrarSesiones = db.pauseAt("google_app_sessions", "delete");
      const baja = desconectar(vieja.cookie);
      await borrarSesiones.reached;

      const nueva = reconectar();
      assert.equal((await suscribir(nueva.cookie, NUEVO)).status, 201);

      borrarSesiones.release();
      assert.equal((await baja).status, 204);
      assert.ok(sesionesDe(userId).includes(nueva.hash));
      assert.equal(sesionesDe(userId).includes(vieja.hash), false);
      assert.deepEqual(endpointsDe(userId), [NUEVO]);
      assert.deepEqual(await ambosCanales(userId), [NUEVO, NUEVO]);
    });

    test("sin reconexión, Desconectar sigue borrando autorización, sesiones y suscripciones (incluidas session_id null y colgantes)", async () => {
      const vieja = await prepararViejo();
      await pushRepo.savePushSubscription({ userId, endpoint: "https://fcm.test/heredada", p256dh: "p", auth: "a" });
      await pushRepo.savePushSubscription({ userId, sessionId: "sesion-borrada-hace-tiempo", endpoint: "https://fcm.test/colgante", p256dh: "p", auth: "a" });
      const otra = sesion({ uid: otroUserId, googleId: "g-otra" });
      assert.equal((await suscribir(otra.cookie, "https://fcm.test/otra")).status, 201);

      assert.equal((await desconectar(vieja.cookie)).status, 204);
      assert.deepEqual(sesionesDe(userId), []);
      assert.deepEqual(endpointsDe(userId), []);
      assert.equal(db.tables.google_authorizations.some((a) => a.user_id === userId), false);
      assert.deepEqual(endpointsDe(otroUserId), ["https://fcm.test/otra"]);
      assert.deepEqual(sesionesDe(otroUserId), [otra.hash]);
    });

    test("hueco conocido (sin transacción): la reconexión actualiza la autorización antes de la foto y crea la sesión después; termina sin Push huérfano ni envíos", async () => {
      const vieja = await prepararViejo();
      // Paso 1 del callback de OAuth: actualiza la autorización (antes de la foto).
      db.tables.google_authorizations.find((a) => a.user_id === userId).updated_at = new Date().toISOString();
      const borrarAuth = db.pauseAt("google_authorizations", "delete");
      const baja = desconectar(vieja.cookie);
      await borrarAuth.reached; // la foto y la relectura ya ocurrieron
      // Paso 2 del callback: crea la sesión, y el alumno activa el Push.
      const nueva = sesion({ createdAt: new Date().toISOString() });
      assert.equal((await suscribir(nueva.cookie, NUEVO)).status, 201);

      borrarAuth.release();
      assert.equal((await baja).status, 204);
      // La cascada de la 008 se lleva la sesión nueva y P2 borra su suscripción colgante:
      // el alumno tiene que volver a conectar, pero no queda Push que nadie controle.
      assert.deepEqual(sesionesDe(userId), []);
      assert.deepEqual(endpointsDe(userId), []);
      assert.deepEqual(await ambosCanales(userId), []);
    });

    test("si falla la lectura de la foto, responde 500 sin borrar nada", async () => {
      const vieja = await prepararViejo();
      const lecturas = db.pauseAt("google_app_sessions", "select", 2); // 1.ª = sesión de la cookie, 2.ª = foto
      const baja = desconectar(vieja.cookie);
      await lecturas.reached;
      db.failNext("google_app_sessions", "select", "57014");
      lecturas.release();
      const res = await baja;
      assert.equal(res.status, 500);
      assert.deepEqual(sesionesDe(userId), [vieja.hash]);
      assert.deepEqual(endpointsDe(userId), [VIEJO]);
      assert.equal(db.tables.google_authorizations.some((a) => a.user_id === userId), true);
    });
  });

  describe("B: alta de una sesión vieja que llega tarde", () => {
    test("B1: la sesión vieja cierra sesión y la nueva se suscribe al mismo endpoint; el alta vieja no la borra", async () => {
      const vieja = sesion({ createdAt: hace(120) });
      const escritura = db.pauseAt("push_subscriptions", "*"); // entre la validación y la escritura del alta vieja
      const altaVieja = suscribir(vieja.cookie, COMPARTIDO, "viejo");
      await escritura.reached;

      assert.equal((await logout(vieja.cookie)).status, 204);
      const nueva = sesion({ createdAt: hace(1) });
      assert.equal((await suscribir(nueva.cookie, COMPARTIDO)).status, 201);

      escritura.release();
      const res = await altaVieja;
      assert.ok(res.status >= 200 && res.status < 300, `status ${res.status}: el navegador no debe darse de baja`);
      assert.equal(fila(COMPARTIDO)?.session_id, nueva.hash);
      assert.equal(fila(COMPARTIDO)?.p256dh, "p-nuevo");
      assert.deepEqual(await ambosCanales(userId), [COMPARTIDO, COMPARTIDO]);
    });

    test("B2: la sesión vieja sigue válida; su alta tardía no reemplaza la de la sesión nueva", async () => {
      const vieja = sesion({ createdAt: hace(120) });
      const escritura = db.pauseAt("push_subscriptions", "*");
      const altaVieja = suscribir(vieja.cookie, COMPARTIDO, "viejo");
      await escritura.reached;

      const nueva = sesion({ createdAt: hace(1) });
      assert.equal((await suscribir(nueva.cookie, COMPARTIDO)).status, 201);

      escritura.release();
      const res = await altaVieja;
      assert.ok(res.status >= 200 && res.status < 300);
      assert.equal(fila(COMPARTIDO).session_id, nueva.hash);
      assert.equal(fila(COMPARTIDO).p256dh, "p-nuevo");
    });

    test("B3: alta tardía de otro alumno (navegador compartido) no se queda con el endpoint del alumno actual", async () => {
      const deOtra = sesion({ uid: otroUserId, googleId: "g-otra", createdAt: hace(120) });
      const escritura = db.pauseAt("push_subscriptions", "*");
      const altaVieja = suscribir(deOtra.cookie, COMPARTIDO, "viejo");
      await escritura.reached;

      assert.equal((await logout(deOtra.cookie)).status, 204);
      const mia = sesion({ createdAt: hace(1) });
      assert.equal((await suscribir(mia.cookie, COMPARTIDO)).status, 201);

      escritura.release();
      await altaVieja;
      assert.equal(fila(COMPARTIDO).user_id, userId);
      assert.equal(fila(COMPARTIDO).session_id, mia.hash);
      assert.deepEqual(await ambosCanales(otroUserId), []);
      assert.deepEqual(await ambosCanales(userId), [COMPARTIDO, COMPARTIDO]);
    });

    test("B4: compare-and-swap: si el endpoint cambia de dueño entre la lectura y la actualización, el alta se reevalúa y no pisa", async () => {
      const antigua = sesion({ createdAt: hace(300) });
      assert.equal((await suscribir(antigua.cookie, COMPARTIDO, "antiguo")).status, 201);
      const media = sesion({ createdAt: hace(60) });
      const reciente = sesion({ createdAt: hace(1) });

      const cas = db.pauseAt("push_subscriptions", "update"); // el UPDATE condicional del alta "media"
      const altaMedia = suscribir(media.cookie, COMPARTIDO, "medio");
      await cas.reached;
      assert.equal((await suscribir(reciente.cookie, COMPARTIDO)).status, 201);

      cas.release();
      const res = await altaMedia;
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { status: "superseded" });
      assert.equal(fila(COMPARTIDO).session_id, reciente.hash);
      assert.equal(fila(COMPARTIDO).p256dh, "p-nuevo");
    });

    test("caso legítimo: una sesión más nueva sí reemplaza la suscripción de una sesión vieja del mismo endpoint", async () => {
      const vieja = sesion({ createdAt: hace(120) });
      assert.equal((await suscribir(vieja.cookie, COMPARTIDO, "viejo")).status, 201);
      const nueva = sesion({ createdAt: hace(1) });
      assert.equal((await suscribir(nueva.cookie, COMPARTIDO)).status, 201);
      assert.equal(fila(COMPARTIDO).session_id, nueva.hash);
      assert.equal(fila(COMPARTIDO).p256dh, "p-nuevo");
      assert.equal(db.tables.push_subscriptions.length, 1);
    });

    test("la misma sesión puede volver a suscribir su endpoint (llaves nuevas)", async () => {
      const mia = sesion();
      assert.equal((await suscribir(mia.cookie, COMPARTIDO, "uno")).status, 201);
      assert.equal((await suscribir(mia.cookie, COMPARTIDO, "dos")).status, 201);
      assert.equal(fila(COMPARTIDO).p256dh, "p-dos");
      assert.equal(db.tables.push_subscriptions.length, 1);
    });
  });
});
