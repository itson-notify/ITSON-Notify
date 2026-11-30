// ITN-28 - Repo real de notificationService sobre Supabase (notifications_log,
// migración 002, y push_subscriptions, migración 009). Contrato en
// backend/src/services/README.md.
const { check } = require("../utils/errors");

// unique (grade_change_id, channel) de la migración 002.
const NOTIFICATIONS_ON_CONFLICT = "grade_change_id,channel";
// unique (endpoint) de la migración 009: propiedad exclusiva por navegador/dispositivo.
const PUSH_SUBSCRIPTIONS_ON_CONFLICT = "endpoint";

const LOG_COLUMNS = "id,user_id,grade_change_id,channel,payload,status,attempts";
const PUSH_COLUMNS = "id,user_id,session_id,endpoint,p256dh,auth,user_agent";

// Códigos de Postgres para una columna o tabla inexistente (migración sin aplicar).
const UNDEFINED_COLUMN = "42703";
const UNDEFINED_TABLE = "42P01";

// Tope de pendientes que se reintentan por corrida; el resto queda para la
// siguiente.
const PENDING_LIMIT = 100;

const contextKey = (subjectId, externalItemId) => `${subjectId}\u0000${externalItemId}`;

function createNotificationRepository(supabase) {
  // Inserta la fila en 'pending' ignorando el conflicto. Con ignoreDuplicates,
  // .select() devuelve vacío si ya existía: entonces se lee la existente sin
  // modificarla.
  async function claimNotification(row) {
    const inserted = check(
      "notifications_log",
      await supabase
        .from("notifications_log")
        .upsert(
          { ...row, status: "pending", attempts: 0 },
          { onConflict: NOTIFICATIONS_ON_CONFLICT, ignoreDuplicates: true },
        )
        .select(LOG_COLUMNS),
    );
    if (inserted.length === 1) return inserted[0];

    return check(
      "notifications_log",
      await supabase
        .from("notifications_log")
        .select(LOG_COLUMNS)
        .eq("grade_change_id", row.grade_change_id)
        .eq("channel", row.channel)
        .single(),
    );
  }

  async function updateNotification(id, patch) {
    check("notifications_log", await supabase.from("notifications_log").update(patch).eq("id", id));
  }

  // Filas del usuario que quedaron 'pending' o 'failed' y aún pueden
  // reintentarse. Sin grade_change_id (cambio borrado) no se reintenta.
  async function listPendingNotifications(userId, maxAttempts) {
    return check(
      "notifications_log",
      await supabase
        .from("notifications_log")
        .select(LOG_COLUMNS)
        .eq("user_id", userId)
        .in("status", ["pending", "failed"])
        .lt("attempts", maxAttempts)
        .not("grade_change_id", "is", null)
        .order("created_at", { ascending: true })
        .limit(PENDING_LIMIT),
    );
  }

  // Nombre de la materia y label del ítem para cada grupo, con una consulta
  // por tabla. refs: [{ subjectId, externalItemId, snapshotId }], donde
  // snapshotId es el snapshot donde está el ítem (el anterior si se borró).
  // Devuelve Map(contextKey -> { subjectName?, itemLabel?, dueAt? }). itemLabel null
  // es el total del curso; si no se encontró la fila, queda undefined. dueAt
  // (ITN-56): ISO, null (sin fecha) o undefined (desconocida).
  async function getItemContext(refs) {
    const context = new Map();
    if (refs.length === 0) return context;
    const unicos = (campo) => [...new Set(refs.map((r) => r[campo]).filter((v) => v != null))];

    const subjectIds = unicos("subjectId");
    const subjects = subjectIds.length
      ? check(
          "subjects",
          await supabase.from("subjects").select("id,name").in("id", subjectIds),
        )
      : [];
    const nombres = new Map(subjects.map((s) => [s.id, s.name]));

    // ITN-56 - También la fecha de entrega (due_at, migración 013). Sin la 013
    // (42703) se lee solo el label y dueAt queda undefined ("desconocida").
    const snapshotIds = unicos("snapshotId");
    const leerGrades = (columnas) =>
      supabase
        .from("snapshot_grades")
        .select(columnas)
        .in("snapshot_id", snapshotIds)
        .in("subject_id", subjectIds)
        .in("external_item_id", unicos("externalItemId"));
    let grades = [];
    if (snapshotIds.length) {
      let res = await leerGrades("snapshot_id,subject_id,external_item_id,grade_label,due_at");
      if (res.error?.code === UNDEFINED_COLUMN) {
        res = await leerGrades("snapshot_id,subject_id,external_item_id,grade_label");
      }
      grades = check("snapshot_grades", res);
    }

    for (const ref of refs) {
      const fila = grades.find(
        (g) =>
          g.snapshot_id === ref.snapshotId &&
          g.subject_id === ref.subjectId &&
          g.external_item_id === ref.externalItemId,
      );
      context.set(contextKey(ref.subjectId, ref.externalItemId), {
        subjectName: nombres.get(ref.subjectId),
        itemLabel: fila ? fila.grade_label : undefined,
        ...(fila && "due_at" in fila ? { dueAt: fila.due_at } : {}),
      });
    }
    return context;
  }

  // Correo del alumno (app_users.email) para el canal email. Solo lee esa
  // columna. Devuelve null si el usuario no existe o no tiene correo.
  async function getUserEmail(userId) {
    const row = check(
      "app_users",
      await supabase.from("app_users").select("email").eq("id", userId).maybeSingle(),
    );
    return row?.email ?? null;
  }

  // Guarda o reasigna exclusivamente la suscripción Web Push de un dispositivo
  // vinculándola a la sesión actual del dispositivo.
  async function savePushSubscription({
    userId,
    sessionId = null,
    endpoint,
    p256dh,
    auth,
    userAgent = null,
  }) {
    const rows = check(
      "push_subscriptions",
      await supabase
        .from("push_subscriptions")
        .upsert(
          {
            user_id: userId,
            session_id: sessionId,
            endpoint,
            p256dh,
            auth,
            user_agent: userAgent,
            updated_at: new Date().toISOString(),
          },
          { onConflict: PUSH_SUBSCRIPTIONS_ON_CONFLICT },
        )
        .select(PUSH_COLUMNS),
    );
    return rows[0] ?? null;
  }

  async function listPushSubscriptions(userId) {
    return check(
      "push_subscriptions",
      await supabase.from("push_subscriptions").select(PUSH_COLUMNS).eq("user_id", userId),
    );
  }

  // Destinatarios Web Push válidos para un envío. La usan los dos canales push
  // (calificaciones y tareas de Classroom) y el plan de canales del worker.
  // Falla cerrado: cualquier error de lectura lanza PersistenceError y quien
  // llama no envía. Lecturas separadas, todas filtradas por user_id:
  //   1. Purga ITN-54 de las sesiones marcadas por un logout fallido.
  //   2. Autorización de Google del alumno. Sin fila -> nadie. Cualquier status
  //      cuenta (needs_relink incluido): ver README, «Destinatarios Web Push».
  //   3. Solo suscripciones cuyo session_id es una sesión existente del mismo
  //      alumno y google_id, sin revoked_at. No se mira expires_at: el Push debe
  //      seguir llegando cuando la sesión caduca a las 24 h. session_id null o de
  //      una sesión borrada -> no se envía. Los ids de sesión son aleatorios y no
  //      se reutilizan, así que una sesión nueva no revalida filas viejas; solo
  //      un alta nueva del mismo endpoint (upsert) la reasigna a la sesión actual.
  // Devuelve { authorized, subscriptions, skipped } (skipped: filas descartadas).
  async function listDeliverablePushSubscriptions(userId) {
    await purgeRevokedPushSubscriptions(userId);
    const authorization = check(
      "google_authorizations",
      await supabase
        .from("google_authorizations")
        .select("user_id,google_id")
        .eq("user_id", userId)
        .maybeSingle(),
    );
    if (!authorization || authorization.user_id !== userId) {
      return { authorized: false, subscriptions: [], skipped: 0 };
    }

    const subs = await listPushSubscriptions(userId);
    const sessionIds = [...new Set(subs.map((s) => s.session_id).filter(Boolean))];
    // "*": sin la 011 pedir revoked_at daría 42703; entonces llega undefined.
    const sessions = sessionIds.length
      ? check(
          "google_app_sessions",
          await supabase
            .from("google_app_sessions")
            .select("*")
            .eq("user_id", userId)
            .in("id", sessionIds),
        )
      : [];
    const valid = new Set(
      sessions
        .filter((s) => s.user_id === userId && s.google_id === authorization.google_id && !s.revoked_at)
        .map((s) => s.id),
    );
    const subscriptions = subs.filter((s) => s.session_id && valid.has(s.session_id));
    return { authorized: true, subscriptions, skipped: subs.length - subscriptions.length };
  }

  async function deletePushSubscription(userId, endpoint) {
    check(
      "push_subscriptions",
      await supabase.from("push_subscriptions").delete().eq("user_id", userId).eq("endpoint", endpoint),
    );
  }

  async function deleteSessionPushSubscriptions(userId, sessionId) {
    check(
      "push_subscriptions",
      await supabase
        .from("push_subscriptions")
        .delete()
        .eq("user_id", userId)
        .eq("session_id", sessionId),
    );
  }

  // Borrado compensatorio del alta (POST /push/subscriptions): solo la fila de
  // este endpoint que sigue ligada a esta sesión y a este alumno.
  async function deleteSessionEndpointPushSubscription(userId, sessionId, endpoint) {
    check(
      "push_subscriptions",
      await supabase
        .from("push_subscriptions")
        .delete()
        .eq("user_id", userId)
        .eq("session_id", sessionId)
        .eq("endpoint", endpoint),
    );
  }

  // Desconectar Classroom: borra todas las suscripciones Web Push del alumno, en
  // todos sus dispositivos y también las de session_id null. Devuelve cuántas
  // borró. 42P01 (falta la 009): no hay suscripciones -> 0. Cualquier otro error
  // lanza PersistenceError: quien llama decide fallar cerrado.
  async function deleteAllPushSubscriptions(userId) {
    const deleted = await supabase
      .from("push_subscriptions")
      .delete()
      .eq("user_id", userId)
      .select("id");
    if (deleted.error?.code === UNDEFINED_TABLE) return 0;
    return check("push_subscriptions", deleted).length;
  }

  // ITN-54 - Purga las suscripciones Web Push de las sesiones que el logout marcó
  // con revoked_at (migración 011) y luego borra esas sesiones. Solo toca sesiones
  // marcadas: Desconectar borra sesiones sin marcarlas y las filas con session_id
  // null nunca coinciden. Lanza PersistenceError si falla: quien llama decide
  // fallar cerrado.
  //   42703 al leer: falta la 011, no puede haber marcas -> no hace nada.
  //   42P01 al borrar Push: falta la 009, no hay suscripciones -> solo borra sesiones.
  async function purgeRevokedPushSubscriptions(userId) {
    const revoked = await supabase
      .from("google_app_sessions")
      .select("id")
      .eq("user_id", userId)
      .not("revoked_at", "is", null);
    if (revoked.error?.code === UNDEFINED_COLUMN) return { sessions: 0, subscriptions: 0 };
    const ids = check("google_app_sessions", revoked).map((row) => row.id);
    if (ids.length === 0) return { sessions: 0, subscriptions: 0 };

    const deleted = await supabase
      .from("push_subscriptions")
      .delete()
      .eq("user_id", userId)
      .in("session_id", ids)
      .select("id");
    const subscriptions = deleted.error?.code === UNDEFINED_TABLE
      ? 0
      : check("push_subscriptions", deleted).length;

    check(
      "google_app_sessions",
      await supabase
        .from("google_app_sessions")
        .delete()
        .eq("user_id", userId)
        .in("id", ids)
        .not("revoked_at", "is", null),
    );
    return { sessions: ids.length, subscriptions };
  }

  return {
    claimNotification,
    updateNotification,
    listPendingNotifications,
    getItemContext,
    getUserEmail,
    savePushSubscription,
    listPushSubscriptions,
    listDeliverablePushSubscriptions,
    deletePushSubscription,
    deleteSessionPushSubscriptions,
    deleteSessionEndpointPushSubscription,
    deleteAllPushSubscriptions,
    purgeRevokedPushSubscriptions,
  };
}

module.exports = {
  createNotificationRepository,
  contextKey,
  NOTIFICATIONS_ON_CONFLICT,
  PUSH_SUBSCRIPTIONS_ON_CONFLICT,
  PENDING_LIMIT,
};
