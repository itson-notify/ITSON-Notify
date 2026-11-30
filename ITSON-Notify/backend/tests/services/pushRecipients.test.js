// Filtro de destinatarios Web Push (listDeliverablePushSubscriptions) en los dos
// canales: calificaciones (webPushChannel) y tareas de Classroom
// (createClassroomWebPushTransport). Cada prueba cuenta las llamadas al proveedor
// (web-push simulado). Datos inventados.
const { describe, test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createFakeSupabase } = require("../helpers/fakeSupabase");
const { createLogger } = require("../../src/utils/logger");
const { webPushChannel } = require("../../src/services/notificationChannels");
const { createClassroomWebPushTransport } = require("../../src/services/classroomDeliveryService");
const { createNotificationRepository } = require("../../src/repositories/notificationRepository");
const { createClassroomDeliveryRepository } = require("../../src/repositories/classroomDeliveryRepository");

const EMAIL_A = "alumna@potros.itson.edu.mx";
const EMAIL_B = "alumnob@potros.itson.edu.mx";
const hora = (h) => new Date(Date.now() + h * 3600_000).toISOString();

describe("Destinatarios Web Push: autorización y sesión", () => {
  let db, pushRepo, logs, llamadas, A, B;

  function alumno(email, googleId) {
    const userId = crypto.randomUUID();
    db.tables.app_users.push({ id: userId, email });
    db.tables.google_authorizations.push({ user_id: userId, google_id: googleId, email, scope: "classroom", refresh_token: "cifrado", status: "active" });
    return { userId, googleId };
  }
  function sesion(al, { expiresAt = hora(1), revokedAt = null } = {}) {
    const id = crypto.randomBytes(16).toString("hex");
    db.tables.google_app_sessions.push({ id, user_id: al.userId, google_id: al.googleId, expires_at: expiresAt, revoked_at: revokedAt });
    return id;
  }
  function suscripcion(al, endpoint, sessionId) {
    db.tables.push_subscriptions.push({ id: crypto.randomUUID(), user_id: al.userId, session_id: sessionId, endpoint, p256dh: "p", auth: "a" });
  }

  const webpushImpl = () => ({ setVapidDetails: () => {}, sendNotification: async (sub) => { llamadas.push(sub.endpoint); } });
  const logger = () => createLogger((l) => logs.push(l));
  const calificacion = (al) => webPushChannel({ vapidPublicKey: "pub", vapidPrivateKey: "priv", pushRepo, webpushImpl: webpushImpl(), logger: logger() })
    .send({ subject: "ITSON Notify", text: "Cálculo: 90 a 95." }, { userId: al.userId, gradeChangeId: "gc-1" });
  const tarea = (al) => createClassroomWebPushTransport({ vapidPublicKey: "pub", vapidPrivateKey: "priv", pushRepo, webpushImpl: webpushImpl(), logger: logger() })
    .send({ subject: "Tarea nueva", text: "IA: Práctica 3" }, { user_id: al.userId, event_id: "ev-1" });
  const eventos = () => logs.map((l) => JSON.parse(l));
  const sinDatosPersonales = () => {
    const texto = logs.join("\n");
    for (const privado of [EMAIL_A, EMAIL_B, A.userId, B.userId, "fcm.test"]) assert.equal(texto.includes(privado), false, privado);
  };

  beforeEach(() => {
    db = createFakeSupabase();
    pushRepo = createNotificationRepository(db.client);
    logs = [];
    llamadas = [];
    A = alumno(EMAIL_A, "g-a");
    B = alumno(EMAIL_B, "g-b");
  });

  test("sin autorización de Google no se envía por ningún canal y se registra solo el código", async () => {
    suscripcion(A, "https://fcm.test/a", sesion(A));
    db.tables.google_authorizations = db.tables.google_authorizations.filter((a) => a.user_id !== A.userId);

    await assert.rejects(calificacion(A), /sin autorización de Google/);
    assert.deepEqual(await tarea(A), { status: "blocked", errorCode: "authorization_revoked" });
    assert.deepEqual(llamadas, []);
    const bloqueos = eventos().filter((e) => e.event === "push_recipients_blocked");
    assert.deepEqual(bloqueos.map((e) => [e.error_code, e.step]), [["push_no_authorization", "grades"], ["authorization_revoked", "classroom"]]);
    sinDatosPersonales();
  });

  for (const [nombre, tabla] of [["autorización", "google_authorizations"], ["sesiones", "google_app_sessions"], ["suscripciones", "push_subscriptions"]]) {
    test(`si falla la lectura de ${nombre}, falla cerrado en los dos canales sin llamar al proveedor`, async () => {
      suscripcion(A, "https://fcm.test/a", sesion(A));
      // La purga ITN-54 ya lee google_app_sessions primero; el fallo cae en la primera lectura de la tabla.
      db.failNext(tabla, "select", "57014");
      await assert.rejects(calificacion(A), /No se pudieron leer los destinatarios/);
      db.failNext(tabla, "select", "57014");
      assert.deepEqual(await tarea(A), { status: "not_accepted", permanent: false, errorCode: "push_recipients_lookup_failed" });
      assert.deepEqual(llamadas, []);
      const fallos = eventos().filter((e) => e.event === "push_recipients_lookup_failed");
      assert.deepEqual(fallos.map((e) => [e.error_code, e.step]), [["57014", "grades"], ["57014", "classroom"]]);
      for (const e of fallos) assert.deepEqual(Object.keys(e).sort(), ["error_code", "event", "level", "step", "ts"]);
      sinDatosPersonales();
    });
  }

  test("si falla la lectura de sesiones del filtro (después de la purga), tampoco se envía", async () => {
    suscripcion(A, "https://fcm.test/a", sesion(A));
    for (const enviar of [() => calificacion(A), () => tarea(A)]) {
      const lectura = db.pauseAt("google_app_sessions", "select", 2); // 1.ª = purga, 2.ª = filtro
      const envio = enviar().then((r) => r, (e) => e);
      await lectura.reached;
      db.failNext("google_app_sessions", "select", "57014");
      lectura.release();
      const r = await envio;
      assert.ok(r instanceof Error ? /destinatarios/.test(r.message) : r.errorCode === "push_recipients_lookup_failed");
    }
    assert.deepEqual(llamadas, []);
  });

  test("la sesión caducada (expires_at pasado) pero no revocada sigue recibiendo", async () => {
    suscripcion(A, "https://fcm.test/a-caducada", sesion(A, { expiresAt: hora(-48) }));
    await calificacion(A);
    assert.equal((await tarea(A)).status, "accepted");
    assert.deepEqual(llamadas, ["https://fcm.test/a-caducada", "https://fcm.test/a-caducada"]);
  });

  test("no se envía a session_id null, a una sesión borrada, revocada ni de otro alumno; sí a la válida", async () => {
    const valida = sesion(A);
    suscripcion(A, "https://fcm.test/a-valida", valida);
    suscripcion(A, "https://fcm.test/a-heredada", null);
    suscripcion(A, "https://fcm.test/a-borrada", "sesion-que-ya-no-existe");
    suscripcion(A, "https://fcm.test/a-con-sesion-de-b", sesion(B));
    // Revocada, con la purga ITN-54 fallando en el borrado: el filtro la descarta igual.
    suscripcion(A, "https://fcm.test/a-revocada", sesion(A, { revokedAt: hora(-1) }));

    // Sin fallos: la purga borra la revocada y el filtro descarta las otras tres.
    await calificacion(A);
    assert.deepEqual(llamadas, ["https://fcm.test/a-valida"]);
    assert.ok(eventos().some((e) => e.event === "push_recipients_filtered" && e.count === 3 && e.step === "grades"));
    // Las filas descartadas no se borran: las lista el plan de saneamiento.
    assert.equal(db.tables.push_subscriptions.filter((s) => s.user_id === A.userId).length, 4);

    llamadas.length = 0;
    const r = await tarea(A);
    assert.equal(r.status, "accepted");
    assert.deepEqual(llamadas, ["https://fcm.test/a-valida"]);
  });

  test("si la purga ITN-54 falla al borrar, no se envía (falla cerrado), ni siquiera a la válida", async () => {
    suscripcion(A, "https://fcm.test/a-valida", sesion(A));
    suscripcion(A, "https://fcm.test/a-revocada", sesion(A, { revokedAt: hora(-1) }));
    db.failNext("push_subscriptions", "delete");
    await assert.rejects(calificacion(A), /No se pudieron leer los destinatarios/);
    assert.deepEqual(llamadas, []);
  });

  test("aislamiento: el huérfano de A no recibe y B, válido, sí", async () => {
    suscripcion(A, "https://fcm.test/a-huerfana", "sesion-borrada");
    suscripcion(B, "https://fcm.test/b", sesion(B));

    await assert.rejects(calificacion(A), /sin suscripciones/);
    assert.deepEqual(await tarea(A), { status: "blocked", errorCode: "push_no_subscriptions" });
    assert.deepEqual(llamadas, []);

    await calificacion(B);
    assert.equal((await tarea(B)).status, "accepted");
    assert.deepEqual(llamadas, ["https://fcm.test/b", "https://fcm.test/b"]);
  });

  test("autorización en needs_relink: se sigue enviando el Push (decisión marcada para Julián)", async () => {
    db.tables.google_authorizations.find((a) => a.user_id === A.userId).status = "needs_relink";
    suscripcion(A, "https://fcm.test/a", sesion(A));
    await calificacion(A);
    assert.deepEqual(llamadas, ["https://fcm.test/a"]);
  });

  test("el plan de canales del worker usa el mismo filtro", async () => {
    const deliveryRepo = createClassroomDeliveryRepository(db.client, { pushRepo });
    suscripcion(A, "https://fcm.test/a-huerfana", "sesion-borrada");
    assert.equal(await deliveryRepo.hasActivePushSubscriptions(A.userId), false);
    suscripcion(A, "https://fcm.test/a", sesion(A));
    assert.equal(await deliveryRepo.hasActivePushSubscriptions(A.userId), true);
  });
});
