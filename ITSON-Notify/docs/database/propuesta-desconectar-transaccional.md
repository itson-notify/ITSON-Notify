# Propuesta (no aplicada): Desconectar Classroom en una función SQL transaccional

> **Propuesta, no aplicada.** Necesita autorización de Julián por separado. No está en `database/migrations/` y el
> backend no la usa.
>
> **Sin número de migración.** El número se asigna al aplicarla: el siguiente libre en ese momento, según
> `database/migrations/` y `list_migrations` de producción. **No usar el 023**, que está reservado para otra
> migración (estado de iVirtual). Abajo aparece como `NNN`.

## Qué cierra

Sin transacción, Desconectar toma una foto y borra solo lo que había en ella (README, «Desconectar y Web Push»).
Queda un hueco: el callback de OAuth actualiza la autorización **antes** de la foto y crea su sesión **después** de
la relectura. Entonces `updated_at` coincide, la autorización se borra y la cascada de la 008 se lleva la sesión
nueva. El resultado es seguro (sin Push huérfano ni envíos), pero el alumno tiene que volver a conectar.

En una función, todo ocurre en una transacción que bloquea la fila de la autorización:

- La sesión nueva necesita la llave foránea `google_app_sessions.google_id → google_authorizations(google_id)`
  (008). Su `insert` toma `FOR KEY SHARE` sobre esa fila, que choca con nuestro `FOR UPDATE`, así que espera al
  commit. Después falla por la llave foránea: el callback responde error y el alumno reintenta, ya sobre un estado
  limpio.
- El `update` de la autorización del callback también espera. Después ve que la fila ya no existe (0 filas) y la
  inserción de la sesión falla igual.
- Un alta Push que llegue en medio ve la sesión borrada en su re-chequeo y compensa (`app.js`). No cambia.

Así, una reconexión concurrente queda **antes** de Desconectar (y Desconectar la ve en su lectura bajo bloqueo) o
**después** (y falla de forma visible). Nunca hay borrados parciales.

## Migración propuesta (`NNN_disconnect_classroom.sql`)

```sql
-- NNN (PROPUESTA; número al aplicarla, nunca 023) - Desconectar Classroom en una transacción.
-- Requiere 008, 009 y 011. Idempotente. No ejecutar sin GO de Julián.
begin;
set local lock_timeout = '5s';

create or replace function public.disconnect_classroom(p_user_id uuid, p_google_id text)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_auth record;
  v_sessions text[];
  v_push integer;
begin
  -- Bloquea la autorización: una reconexión concurrente (update de la fila o insert
  -- de una sesión con FK a ella) espera al commit.
  select user_id, google_id into v_auth
    from public.google_authorizations
    where user_id = p_user_id and google_id = p_google_id
    for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  select coalesce(array_agg(id), '{}') into v_sessions
    from public.google_app_sessions where user_id = p_user_id;

  delete from public.push_subscriptions ps
    where ps.user_id = p_user_id
      and (ps.session_id is null
           or ps.session_id = any (v_sessions)
           or not exists (select 1 from public.google_app_sessions s where s.id = ps.session_id));
  get diagnostics v_push = row_count;

  -- Cascada 008: arrastra las sesiones de ese google_id.
  delete from public.google_authorizations where user_id = p_user_id and google_id = p_google_id;
  delete from public.google_app_sessions where user_id = p_user_id and id = any (v_sessions);

  return jsonb_build_object('status', 'disconnected', 'push_deleted', v_push);
end;
$$;

revoke all on function public.disconnect_classroom(uuid, text) from public, anon, authenticated;
grant execute on function public.disconnect_classroom(uuid, text) to service_role;

commit;
```

`security invoker`: corre con los permisos de `service_role`, que ya tiene `select` y `delete` sobre las tres tablas.
No abre acceso nuevo.

### Cambio en el backend, si se aprueba

`DELETE /auth/google/session` llamaría a `supabase.rpc("disconnect_classroom", { p_user_id, p_google_id })` en lugar
de los pasos 0 a 4.

- `PGRST202` (la función no existe): usa el flujo actual con foto, para poder desplegar el código antes o después
  de la migración.
- Cualquier otro error: 500, sin borrar nada (la transacción se revierte entera).
- El re-chequeo y el compare-and-swap del alta (`app.js`, `claimPushSubscription`) se quedan: siguen cubriendo un
  alta que escribe después del commit.

## Pruebas

**En SQL**, en una rama de Supabase o una base local, nunca en producción. Datos inventados.

1. **Funcional**, dentro de `begin … rollback`. Un alumno con autorización, dos sesiones y suscripciones: dos con
   sesión, una null y una colgante. Otro alumno con lo suyo.
   - `select public.disconnect_classroom(<A>, '<g-a>')` → `disconnected`.
   - Del alumno A no queda nada en las tres tablas. Las filas del alumno B siguen iguales.
   - `rollback`.
2. **Concurrencia**, determinista y sin `pg_sleep`, con dos conexiones (`psql` en dos terminales) y pasos
   explícitos:
   - Conexión 1: `begin; select public.disconnect_classroom(<A>, '<g-a>');` (no hace commit todavía).
   - Conexión 2: `insert into google_app_sessions (id, user_id, google_id, expires_at) values ('s-nueva', <A>,
     '<g-a>', now() + interval '1 day');` → queda **esperando**.
   - Conexión 1: `commit;`
   - Conexión 2: el `insert` falla con `23503` (llave foránea). No queda ninguna sesión de A.
   - Variante: en la conexión 2, `update google_authorizations set updated_at = now() where user_id = <A>;` →
     espera y luego responde `UPDATE 0`.
3. **En JS**, un handler de `db.rpcHandlers.disconnect_classroom` en el Supabase falso con el mismo efecto, y los
   escenarios de `backend/tests/routes/pushReconnectRace.test.js` y `pushSubscribeRace.test.js`. Casos nuevos:
   - `PGRST202`: usa el flujo con foto.
   - Error de la RPC: 500 sin borrar nada.

## Rollback

```sql
-- Rollback de la migración NNN (PROPUESTA).
begin;
drop function if exists public.disconnect_classroom(uuid, text);
commit;
```

Con el respaldo de `PGRST202`, el backend vuelve solo al flujo con foto. La función no guarda estado propio, así que
borrarla no pierde datos.

## Relación con la otra propuesta

[La propuesta de destinatarios válidos](propuesta-push-destinatarios-validos.md) es independiente: hace atómica la
lectura de destinatarios para enviar, y esta hace atómico el borrado de Desconectar. Se pueden aprobar por separado.
