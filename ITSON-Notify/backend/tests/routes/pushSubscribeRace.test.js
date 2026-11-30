// Carrera entre POST /push/subscriptions y Desconectar (DELETE /auth/google/session).
// Intercalados deterministas: db.pauseAt detiene una sentencia concreta del Supabase
// falso hasta que la prueba la suelta. Sin esperas por tiempo ni aleatoriedad.
// Datos inventados.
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
const GOOGLE_ID = "g-carrera";
const LAPTOP = "https://fcm.test/laptop";
const TELEFONO = "https://fcm.test/telefono";
const OTRO = "https://fcm.test/otro-alumno";

const hash = (id) => crypto.createHash("sha256").update(id).digest("hex");

describe("Carrera entre el alta Push y Desconectar", () => {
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

  // .then() dispara la petición sin esperar a que termine.
  const suscribir = (cookie, endpoint) => request(app).post("/push/subscriptions")
    .set("Origin", FRONTEND).set("Cookie", cookie)
    .send({ subscription: { endpoint, keys: { p256dh: `p-${endpoint}`, auth: `a-${endpoint}` } } })
    .then((r) => r);
  const desconectar = (cookie) => request(app).delete("/auth/google/session")
    .set("Origin", FRONTEND).set("Cookie", cookie).then((r) => r);
  const logout = (cookie) => request(app).post("/auth/google/logout")
    .set("Origin", FRONTEND).set("Cookie", cookie).then((r) => r);

  const endpointsDe = (uid) => db.tables.push_subscriptions
    .filter((s) => s.user_id === uid).map((s) => s.endpoint).sort();
  const eventos = () => logs.map((l) => JSON.parse(l));
  const sinDatosPersonales = () => {
    const texto = logs.join("\n");
    for (const privado of [LAPTOP, TELEFONO, EMAIL, userId, "fcm.test"]) {
      assert.equal(texto.includes(privado), false, privado);
    }
  };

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

  // Intenta un aviso por cada canal push (calificaciones y tareas de Classroom)
  // y devuelve las llamadas al proveedor (web-push simulado).
  async function intentarAmbosCanales(uid) {
    const proveedor = [];
    const webpushImpl = { setVapidDetails: () => {}, sendNotification: async (sub) => { proveedor.push(sub.endpoint); } };
    const calificacion = await webPushChannel({ vapidPublicKey: vapidKeys.publicKey, vapidPrivateKey: vapidKeys.privateKey, pushRepo, webpushImpl })
      .send({ subject: "ITSON Notify", text: "Cálculo: 90 a 95." }, { userId: uid, gradeChangeId: "gc-2" })
      .then(() => "enviado", (e) => e.message);
    const tareaClassroom = await createClassroomWebPushTransport({ vapidPublicKey: vapidKeys.publicKey, vapidPrivateKey: vapidKeys.privateKey, pushRepo, webpushImpl })
      .send({ subject: "Tarea nueva", text: "IA: Práctica 3" }, { user_id: uid, event_id: "ev-2" });
    return { proveedor, calificacion, tareaClassroom };
  }

  // Simula el callback de OAuth al reconectar: autorización nueva y sesión nueva.
  function reconectar() {
    db.tables.google_authorizations.push({ user_id: userId, google_id: GOOGLE_ID, email: EMAIL, scope: "classroom", refresh_token: "cifrado-nuevo" });
    return sesion();
  }

  beforeEach(() => {
    db = createFakeSupabase();
    secret = crypto.randomBytes(32).toString("hex");
    userId = crypto.randomUUID();
    otroUserId = crypto.randomUUID();
    logs = [];
    db.tables.app_users.push({ id: userId, email: EMAIL }, { id: otroUserId, email: "otro@potros.itson.edu.mx" });
    db.tables.google_authorizations.push(
      { user_id: userId, google_id: GOOGLE_ID, email: EMAIL, scope: "classroom", refresh_token: "cifrado" },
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

  test("(i) el alta valida, Desconectar termina y después llega el upsert: el re-chequeo borra la fila y responde 401", async () => {
    const laptop = sesion();
    const telefono = sesion();
    const otra = sesion(otroUserId, "g-otro");
    assert.equal((await suscribir(otra.cookie, OTRO)).status, 201);

    const upsert = db.pauseAt("push_subscriptions", "insert");
    const alta = suscribir(laptop.cookie, LAPTOP);
    await upsert.reached; // S1 ya leyó la sesión como válida

    assert.equal((await desconectar(telefono.cookie)).status, 204);
    assert.deepEqual(endpointsDe(userId), []);

    upsert.release(); // S2 escribe después de todo Desconectar
    const res = await alta;
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: "no_autenticado" });
    assert.deepEqual(endpointsDe(userId), []);
    assert.ok(eventos().some((e) => e.event === "push_subscription_compensated"));
    // El otro alumno no se toca.
    assert.deepEqual(endpointsDe(otroUserId), [OTRO]);
    sinDatosPersonales();
  });

  test("(ii-a) el upsert ocurre antes del barrido previo y el re-chequeo después: no queda fila", async () => {
    const laptop = sesion();
    const telefono = sesion();

    const recheck = db.pauseAt("google_app_sessions", "select", 2); // 1.ª = S1, 2.ª = S3
    const alta = suscribir(laptop.cookie, LAPTOP);
    await recheck.reached;
    assert.deepEqual(endpointsDe(userId), [LAPTOP]); // S2 ya escribió

    assert.equal((await desconectar(telefono.cookie)).status, 204);
    assert.deepEqual(endpointsDe(userId), []);

    recheck.release();
    assert.equal((await alta).status, 401);
    assert.deepEqual(endpointsDe(userId), []);
  });

  test("(ii-b) el alta completa (201) entre el barrido previo y el borrado de la autorización: el barrido final la borra", async () => {
    const laptop = sesion();
    const telefono = sesion();

    const borrarAuth = db.pauseAt("google_authorizations", "delete");
    const baja = desconectar(telefono.cookie);
    await borrarAuth.reached; // P1 ya barrió, la sesión sigue válida

    assert.equal((await suscribir(laptop.cookie, LAPTOP)).status, 201);
    assert.deepEqual(endpointsDe(userId), [LAPTOP]);

    borrarAuth.release();
    assert.equal((await baja).status, 204);
    assert.deepEqual(endpointsDe(userId), []);
    assert.ok(eventos().some((e) => e.event === "push_subscriptions_deleted" && e.step === "disconnect_final" && e.count === 1));
  });

  test("(iii) falla el borrado compensatorio: responde 401, registra el evento sin datos personales y queda una huérfana", async () => {
    const laptop = sesion();
    const telefono = sesion();

    const upsert = db.pauseAt("push_subscriptions", "insert");
    const alta = suscribir(laptop.cookie, LAPTOP);
    await upsert.reached;
    assert.equal((await desconectar(telefono.cookie)).status, 204);

    db.failNext("push_subscriptions", "delete", "XX000"); // el siguiente borrado es el compensatorio
    upsert.release();
    assert.equal((await alta).status, 401);

    const fallo = eventos().find((e) => e.event === "push_subscription_compensation_failed");
    assert.ok(fallo);
    assert.deepEqual(Object.keys(fallo).sort(), ["error_code", "event", "level", "step", "ts"]);
    assert.equal(fallo.error_code, "XX000");
    sinDatosPersonales();
    // Huérfana: la cubre el plan de saneamiento (docs/database/saneamiento-push-huerfanas.md).
    assert.deepEqual(endpointsDe(userId), [LAPTOP]);

    // Ningún canal le envía: el alumno ya no tiene autorización. Cero llamadas al proveedor.
    const r = await intentarAmbosCanales(userId);
    assert.deepEqual(r.proveedor, []);
    assert.match(r.calificacion, /sin autorización de Google/);
    assert.deepEqual(r.tareaClassroom, { status: "blocked", errorCode: "authorization_revoked" });
  });

  test("(iv) falla el barrido final de Desconectar: responde 204, registra el evento y queda la fila del alta concurrente", async () => {
    const laptop = sesion();
    const telefono = sesion();

    const borrarAuth = db.pauseAt("google_authorizations", "delete");
    const baja = desconectar(telefono.cookie);
    await borrarAuth.reached;
    assert.equal((await suscribir(laptop.cookie, LAPTOP)).status, 201);

    db.failNext("push_subscriptions", "delete", "XX000");
    borrarAuth.release();
    assert.equal((await baja).status, 204);
    assert.equal(db.tables.google_authorizations.some((a) => a.user_id === userId), false);
    const fallo = eventos().find((e) => e.event === "push_disconnect_final_cleanup_failed");
    assert.equal(fallo?.error_code, "XX000");
    sinDatosPersonales();
    assert.deepEqual(endpointsDe(userId), [LAPTOP]);

    const r = await intentarAmbosCanales(userId);
    assert.deepEqual(r.proveedor, []);
    assert.match(r.calificacion, /sin autorización de Google/);
    assert.deepEqual(r.tareaClassroom, { status: "blocked", errorCode: "authorization_revoked" });
  });

  test("(iii) y luego reconexión: la huérfana sigue ligada a una sesión borrada y no recibe; el dispositivo nuevo sí", async () => {
    const laptop = sesion();
    const telefono = sesion();
    const upsert = db.pauseAt("push_subscriptions", "insert");
    const alta = suscribir(laptop.cookie, LAPTOP);
    await upsert.reached;
    assert.equal((await desconectar(telefono.cookie)).status, 204);
    db.failNext("push_subscriptions", "delete", "XX000");
    upsert.release();
    assert.equal((await alta).status, 401);
    assert.deepEqual(endpointsDe(userId), [LAPTOP]); // huérfana con session_id de la sesión borrada

    const nueva = reconectar();
    assert.equal((await suscribir(nueva.cookie, TELEFONO)).status, 201);

    const r = await intentarAmbosCanales(userId);
    assert.deepEqual(r.proveedor, [TELEFONO, TELEFONO]); // un aviso por canal, solo al dispositivo nuevo
    assert.equal(r.calificacion, "enviado");
    assert.equal(r.tareaClassroom.status, "accepted");
  });

  test("(iv) y luego reconexión: la fila del alta concurrente no se reactiva con la sesión nueva", async () => {
    const laptop = sesion();
    const telefono = sesion();
    const borrarAuth = db.pauseAt("google_authorizations", "delete");
    const baja = desconectar(telefono.cookie);
    await borrarAuth.reached;
    assert.equal((await suscribir(laptop.cookie, LAPTOP)).status, 201);
    db.failNext("push_subscriptions", "delete", "XX000");
    borrarAuth.release();
    assert.equal((await baja).status, 204);

    reconectar(); // nueva sesión en otro dispositivo, sin alta Push todavía
    const r = await intentarAmbosCanales(userId);
    assert.deepEqual(r.proveedor, []);
    assert.match(r.calificacion, /sin suscripciones/);
    assert.deepEqual(r.tareaClassroom, { status: "blocked", errorCode: "push_no_subscriptions" });
  });

  test("reconexión concurrente: un alta de la sesión vieja que llega después de reconectar se compensa", async () => {
    const vieja = sesion();
    const upsert = db.pauseAt("push_subscriptions", "insert");
    const alta = suscribir(vieja.cookie, LAPTOP);
    await upsert.reached;
    assert.equal((await desconectar(vieja.cookie)).status, 204);
    const nueva = reconectar();
    assert.equal((await suscribir(nueva.cookie, TELEFONO)).status, 201);

    upsert.release(); // el alta vieja escribe con la sesión ya borrada
    assert.equal((await alta).status, 401);
    assert.deepEqual(endpointsDe(userId), [TELEFONO]);
    const r = await intentarAmbosCanales(userId);
    assert.deepEqual(r.proveedor, [TELEFONO, TELEFONO]);
  });

  test("volver a suscribir el mismo endpoint tras reconectar lo liga a la sesión nueva (alta explícita) y recibe", async () => {
    const laptop = sesion();
    const telefono = sesion();
    const upsert = db.pauseAt("push_subscriptions", "insert");
    const alta = suscribir(laptop.cookie, LAPTOP);
    await upsert.reached;
    assert.equal((await desconectar(telefono.cookie)).status, 204);
    db.failNext("push_subscriptions", "delete", "XX000");
    upsert.release();
    await alta; // huérfana LAPTOP con la sesión vieja

    const nueva = reconectar();
    assert.equal((await suscribir(nueva.cookie, LAPTOP)).status, 201);
    const fila = db.tables.push_subscriptions.find((s) => s.endpoint === LAPTOP);
    assert.equal(fila.session_id, nueva.hash);
    const r = await intentarAmbosCanales(userId);
    assert.deepEqual(r.proveedor, [LAPTOP, LAPTOP]);
  });

  test("aislamiento: el huérfano de un alumno no recibe y otro alumno válido sí, por los dos canales", async () => {
    const laptop = sesion();
    const telefono = sesion();
    const otra = sesion(otroUserId, "g-otro");
    assert.equal((await suscribir(otra.cookie, OTRO)).status, 201);
    const upsert = db.pauseAt("push_subscriptions", "insert");
    const alta = suscribir(laptop.cookie, LAPTOP);
    await upsert.reached;
    assert.equal((await desconectar(telefono.cookie)).status, 204);
    db.failNext("push_subscriptions", "delete", "XX000");
    upsert.release();
    await alta;

    assert.deepEqual((await intentarAmbosCanales(userId)).proveedor, []);
    const otro = await intentarAmbosCanales(otroUserId);
    assert.deepEqual(otro.proveedor, [OTRO, OTRO]);
  });

  test("un alta que corre contra el logout de su propio dispositivo se compensa sin tocar los otros dispositivos", async () => {
    const laptop = sesion();
    const telefono = sesion();
    assert.equal((await suscribir(telefono.cookie, TELEFONO)).status, 201);

    const upsert = db.pauseAt("push_subscriptions", "insert");
    const alta = suscribir(laptop.cookie, LAPTOP);
    await upsert.reached;
    assert.equal((await logout(laptop.cookie)).status, 204);

    upsert.release();
    assert.equal((await alta).status, 401);
    assert.deepEqual(endpointsDe(userId), [TELEFONO]);
  });

  test("el compensatorio no borra el endpoint si otra sesión ya lo reasignó", async () => {
    const vieja = sesion();
    const nueva = sesion();

    const recheck = db.pauseAt("google_app_sessions", "select", 2);
    const alta = suscribir(vieja.cookie, LAPTOP);
    await recheck.reached;
    // La sesión vieja se cierra y el mismo navegador entra con otra sesión y se resuscribe.
    db.tables.google_app_sessions = db.tables.google_app_sessions.filter((s) => s.id !== vieja.hash);
    assert.equal((await suscribir(nueva.cookie, LAPTOP)).status, 201);

    recheck.release();
    // Escenario B: no hay nada de la sesión vieja que compensar y el endpoint ya es de
    // otra sesión. Se responde 2xx (no 401) para que el frontend no dé de baja el
    // navegador, que ahora pertenece a la sesión nueva.
    const res = await alta;
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: "superseded" });
    const fila = db.tables.push_subscriptions.find((s) => s.endpoint === LAPTOP);
    assert.equal(fila?.session_id, nueva.hash);
  });

  test("si falla el re-chequeo de la sesión, compensa y responde 500", async () => {
    const laptop = sesion();
    // S1 pasa; el fallo se arma justo antes de soltar S3.
    const recheck = db.pauseAt("google_app_sessions", "select", 2);
    const alta = suscribir(laptop.cookie, LAPTOP);
    await recheck.reached;
    db.failNext("google_app_sessions", "select", "XX000");
    recheck.release();
    assert.equal((await alta).status, 500);
    assert.deepEqual(endpointsDe(userId), []);
  });

  test("tras desconectar no hay envío a ninguna suscripción del alumno (calificaciones ni tareas de Classroom)", async () => {
    const laptop = sesion();
    const telefono = sesion();
    await suscribir(laptop.cookie, LAPTOP);
    await suscribir(telefono.cookie, TELEFONO);
    await pushRepo.savePushSubscription({ userId, endpoint: "https://fcm.test/heredada", p256dh: "p", auth: "a" });

    assert.equal((await desconectar(laptop.cookie)).status, 204);

    const { entregas, enviar } = canal();
    await assert.rejects(enviar(userId), /sin autorización de Google/);
    assert.deepEqual(entregas, []);

    const enviadas = [];
    const transport = createClassroomWebPushTransport({
      vapidPublicKey: vapidKeys.publicKey,
      vapidPrivateKey: vapidKeys.privateKey,
      pushRepo,
      webpushImpl: { setVapidDetails: () => {}, sendNotification: async (sub) => enviadas.push(sub.endpoint) },
    });
    const outcome = await transport.send({ subject: "Tarea nueva", text: "IA: Práctica 3" }, { user_id: userId, event_id: "ev-1" });
    assert.deepEqual(outcome, { status: "blocked", errorCode: "authorization_revoked" });
    assert.deepEqual(enviadas, []);
  });
});
