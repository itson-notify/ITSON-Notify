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

  // Upsert por endpoint sin comprobar antigüedad de sesiones. La ruta de alta ya
  // no lo usa (usa claimPushSubscription); queda para semillas de pruebas.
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
  //      un alta nueva del mismo endpoint (claimPushSubscription) la reasigna a la sesión actual.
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
  // este endpoint que sigue ligada a esta sesión y a este alumno. Devuelve
  // cuántas borró (0 si otra sesión ya la reasignó).
  async function deleteSessionEndpointPushSubscription(userId, sessionId, endpoint) {
    return check(
      "push_subscriptions",
      await supabase
        .from("push_subscriptions")
        .delete()
        .eq("user_id", userId)
        .eq("session_id", sessionId)
        .eq("endpoint", endpoint)
        .select("id"),
    ).length;
  }

  // ¿A quién pertenece hoy el endpoint? { userId, sessionId } o null.
  async function getEndpointOwner(endpoint) {
    const row = check(
      "push_subscriptions",
      await supabase.from("push_subscriptions").select("user_id,session_id").eq("endpoint", endpoint).maybeSingle(),
    );
    return row ? { userId: row.user_id, sessionId: row.session_id } : null;
  }

  // ¿La sesión `otherId` existe, no está revocada y es más nueva que `mineCreatedAt`?
  // Sin created_at en alguna de las dos no se puede comparar: se trata como no más nueva.
  async function isNewerLiveSession(otherId, mineCreatedAt) {
    const other = check(
      "google_app_sessions",
      await supabase.from("google_app_sessions").select("*").eq("id", otherId).maybeSingle(),
    );
    if (!other || other.revoked_at || !other.created_at || !mineCreatedAt) return false;
    return Date.parse(other.created_at) > Date.parse(mineCreatedAt);
  }

  // Alta del endpoint para esta sesión (escenario B). Sustituye al upsert por
  // endpoint, que dejaba que un alta vieja pisara la fila de una sesión nueva.
  //   - Sin fila: insert. Si otra alta lo insertó a la vez (23505), se reevalúa.
  //   - Fila de esta misma sesión: se actualizan las llaves.
  //   - Fila de otra sesión: si esa sesión existe, no está revocada y es más
  //     nueva que la mía -> "superseded" (no se toca). Si no (borrada, revocada,
  //     más vieja o session_id null) se reasigna.
  // Toda actualización es compare-and-swap en una sola sentencia: solo si la fila
  // sigue ligada al session_id leído. Si cambió entretanto, se reevalúa (hasta 3
  // veces) y si no se estabiliza -> "conflict".
  // Devuelve { status: "saved" | "superseded" | "conflict", row? }.
  async function claimPushSubscription({ userId, sessionId, sessionCreatedAt = null, endpoint, p256dh, auth, userAgent = null }) {
    const patch = { user_id: userId, session_id: sessionId, p256dh, auth, user_agent: userAgent, updated_at: new Date().toISOString() };
    for (let intento = 0; intento < 3; intento += 1) {
      const existing = check(
        "push_subscriptions",
        await supabase.from("push_subscriptions").select("id,user_id,session_id").eq("endpoint", endpoint).maybeSingle(),
      );
      if (!existing) {
        const inserted = await supabase.from("push_subscriptions").insert({ ...patch, endpoint }).select(PUSH_COLUMNS);
        if (inserted.error?.code === "23505") continue;
        return { status: "saved", row: check("push_subscriptions", inserted)[0] ?? null };
      }
      if (existing.session_id !== sessionId && existing.session_id &&
          await isNewerLiveSession(existing.session_id, sessionCreatedAt)) {
        return { status: "superseded" };
      }
      let query = supabase.from("push_subscriptions").update(patch).eq("endpoint", endpoint);
      query = existing.session_id == null ? query.is("session_id", null) : query.eq("session_id", existing.session_id);
      const updated = check("push_subscriptions", await query.select(PUSH_COLUMNS));
      if (updated.length === 1) return { status: "saved", row: updated[0] };
    }
    return { status: "conflict" };
  }

  // Desconectar Classroom (escenario A): borra solo las suscripciones del alumno
  // que existían en la foto de Desconectar, nunca las de una sesión creada
  // después (reconexión concurrente). Tres sentencias, todas filtradas por user_id:
  //   1. session_id dentro de la foto (sessionIds);
  //   2. session_id null (filas legacy);
  //   3. session_id de una sesión que ya no existe (colgantes). Se leen primero
  //      las suscripciones y después las sesiones: toda fila leída apunta a una
  //      sesión que existía antes de esa lectura, así que si después no aparece es
  //      porque se borró. Los ids de sesión no se reutilizan.
  // Filtrar por session_id (no por id de fila) hace que una fila reasignada a una
  // sesión nueva entre la lectura y el borrado no coincida. Devuelve cuántas
  // borró. 42P01 (falta la 009) -> 0. Otro error lanza PersistenceError.
  async function deleteDisconnectPushSubscriptions(userId, sessionIds) {
    const borrar = async (filtro) => {
      const res = await filtro(supabase.from("push_subscriptions").delete().eq("user_id", userId)).select("id");
      if (res.error?.code === UNDEFINED_TABLE) return null;
      return check("push_subscriptions", res).length;
    };
    let total = 0;
    const ids = [...new Set(sessionIds)];
    if (ids.length) {
      const n = await borrar((q) => q.in("session_id", ids));
      if (n === null) return 0;
      total += n;
    }
    const nulas = await borrar((q) => q.is("session_id", null));
    if (nulas === null) return total;
    total += nulas;

    const restantes = check(
      "push_subscriptions",
      await supabase.from("push_subscriptions").select("session_id").eq("user_id", userId),
    );
    const otras = [...new Set(restantes.map((r) => r.session_id).filter((id) => id && !ids.includes(id)))];
    if (otras.length) {
      const vivas = new Set(
        check(
          "google_app_sessions",
          await supabase.from("google_app_sessions").select("id").eq("user_id", userId).in("id", otras),
        ).map((r) => r.id),
      );
      const colgantes = otras.filter((id) => !vivas.has(id));
      if (colgantes.length) total += (await borrar((q) => q.in("session_id", colgantes))) ?? 0;
    }
    return total;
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
    getEndpointOwner,
    claimPushSubscription,
    deleteDisconnectPushSubscriptions,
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
