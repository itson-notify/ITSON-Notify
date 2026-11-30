// Desconectar Classroom borra todas las suscripciones Web Push del alumno, y el
// logout normal sigue funcionando aunque falle su limpieza Push. Datos inventados.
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
const { createNotificationRepository } = require("../../src/repositories/notificationRepository");

const vapidKeys = webPush.generateVAPIDKeys();
const FRONTEND = "http://localhost:5173";
const GOOGLE_ID = "g-desconectar";
const LAPTOP = "https://fcm.test/laptop";
const TELEFONO = "https://fcm.test/telefono";
const OTRO = "https://fcm.test/otro-alumno";

const hash = (id) => crypto.createHash("sha256").update(id).digest("hex");

describe("Desconectar Classroom y suscripciones Web Push", () => {
  let app, db, secret, userId, otroUserId, pushRepo, logs;

  function sesion(uid = userId, googleId = GOOGLE_ID) {
    const sessionId = crypto.randomBytes(16).toString("hex");
    const exp = Date.now() + 60 * 60 * 1000;
    db.tables.google_app_sessions.push({
      id: hash(sessionId), user_id: uid, google_id: googleId,
      expires_at: new Date(exp).toISOString(), revoked_at: null,
    });
    const token = encrypt({ userId: uid, googleId, sessionId, exp }, secret, "google-session");
    return { cookie: `itn41_google_session=${token}`, hash: hash(sessionId) };
  }

  const suscribir = (cookie, endpoint) => request(app).post("/push/subscriptions")
    .set("Origin", FRONTEND).set("Cookie", cookie)
    .send({ subscription: { endpoint, keys: { p256dh: `p-${endpoint}`, auth: `a-${endpoint}` } } });

  const desconectar = (cookie) => request(app).delete("/auth/google/session")
    .set("Origin", FRONTEND).set("Cookie", cookie);

  const logout = (cookie, body = {}) => request(app).post("/auth/google/logout")
    .set("Origin", FRONTEND).set("Cookie", cookie).send(body);

  const endpointsDe = (uid) => db.tables.push_subscriptions
    .filter((s) => s.user_id === uid).map((s) => s.endpoint).sort();

  function canal() {
    const entregas = [];
    const channel = webPushChannel({
      vapidPublicKey: vapidKeys.publicKey,
      vapidPrivateKey: vapidKeys.privateKey,
      pushRepo,
      webpushImpl: { setVapidDetails: () => {}, sendNotification: async (sub) => entregas.push(sub.endpoint) },
    });
    const enviar = (uid) => channel.send({ subject: "ITSON Notify", text: "Cálculo: 90 a 95." }, { userId: uid, gradeChangeId: "gc-1" });
    return { entregas, enviar };
  }

  beforeEach(() => {
    db = createFakeSupabase();
    secret = crypto.randomBytes(32).toString("hex");
    userId = crypto.randomUUID();
    otroUserId = crypto.randomUUID();
    logs = [];
    db.tables.app_users.push({ id: userId, email: "alumno@potros.itson.edu.mx" });
    db.tables.app_users.push({ id: otroUserId, email: "otro@potros.itson.edu.mx" });
    db.tables.google_authorizations.push(
      { user_id: userId, google_id: GOOGLE_ID, email: "alumno@potros.itson.edu.mx", scope: "classroom", refresh_token: "cifrado" },
      { user_id: otroUserId, google_id: "g-otro", email: "otro@potros.itson.edu.mx", scope: "classroom", refresh_token: "cifrado" },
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

  test("tras desconectar, el alumno no conserva suscripciones (ni las de session_id null) y no recibe envíos", async () => {
    const laptop = sesion();
    const telefono = sesion();
    assert.equal((await suscribir(laptop.cookie, LAPTOP)).status, 201);
    assert.equal((await suscribir(telefono.cookie, TELEFONO)).status, 201);
    await pushRepo.savePushSubscription({ userId, endpoint: "https://fcm.test/heredada", p256dh: "p", auth: "a" });

    assert.equal((await desconectar(laptop.cookie)).status, 204);
    assert.deepEqual(endpointsDe(userId), []);
    assert.equal(db.tables.google_app_sessions.filter((s) => s.user_id === userId).length, 0);

    const { entregas, enviar } = canal();
    await assert.rejects(enviar(userId), /sin autorización de Google/);
    assert.deepEqual(entregas, []);
  });

  test("desconectar no toca las suscripciones ni la autorización de otro alumno", async () => {
    const mia = sesion();
    const otra = sesion(otroUserId, "g-otro");
    await suscribir(mia.cookie, LAPTOP);
    await suscribir(otra.cookie, OTRO);

    assert.equal((await desconectar(mia.cookie)).status, 204);
    assert.deepEqual(endpointsDe(otroUserId), [OTRO]);
    assert.equal(db.tables.google_authorizations.some((a) => a.user_id === otroUserId), true);

    const { entregas, enviar } = canal();
    await enviar(otroUserId);
    assert.deepEqual(entregas, [OTRO]);
  });

  test("sin la migración 009 (42P01 al borrar el Push) desconectar termina con 204", async () => {
    const laptop = sesion();
    db.failNext("push_subscriptions", "delete", "42P01");
    assert.equal((await desconectar(laptop.cookie)).status, 204);
    assert.equal(db.tables.google_authorizations.some((a) => a.user_id === userId), false);
  });

  test("el cierre de sesión normal responde 204 aunque falle la limpieza Push", async () => {
    const laptop = sesion();
    const telefono = sesion();
    await suscribir(laptop.cookie, LAPTOP);
    await suscribir(telefono.cookie, TELEFONO);

    db.failNext("push_subscriptions", "delete");
    db.failNext("push_subscriptions", "delete");
    const res = await logout(laptop.cookie, { endpoint: LAPTOP });
    assert.equal(res.status, 204);
    assert.match(res.headers["set-cookie"].join(";"), /itn41_google_session=;/);
    // La sesión ya no da acceso y la autorización de Classroom sigue intacta.
    assert.equal((await request(app).get("/auth/google/session").set("Cookie", laptop.cookie)).status, 401);
    assert.equal(db.tables.google_authorizations.some((a) => a.user_id === userId), true);

    // El logout correcto de otro dispositivo solo quita su propio Push.
    assert.equal((await logout(telefono.cookie)).status, 204);
    assert.equal(endpointsDe(userId).includes(TELEFONO), false);
  });

  test("los logs de desconectar no llevan endpoint, correo ni user_id", async () => {
    const laptop = sesion();
    await suscribir(laptop.cookie, LAPTOP);
    db.failNext("push_subscriptions", "delete");
    assert.equal((await desconectar(laptop.cookie)).status, 500);
    assert.equal((await desconectar(laptop.cookie)).status, 204);

    const texto = logs.join("\n");
    assert.ok(texto.includes('"push_disconnect_cleanup_failed"'));
    assert.ok(texto.includes('"push_subscriptions_deleted"'));
    for (const privado of [LAPTOP, "alumno@potros.itson.edu.mx", userId, "fcm.test"]) {
      assert.equal(texto.includes(privado), false, privado);
    }
  });
});
