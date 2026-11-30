# Propuesta (no aplicada): función SQL de destinatarios Web Push válidos

> **Propuesta, no aplicada.** Necesita autorización de Julián por separado. No está en `database/migrations/` y el
> backend no la usa. El filtro que está en producción es el del repositorio, sin migración
> (`listDeliverablePushSubscriptions` en `backend/src/repositories/notificationRepository.js`).
>
> **Sin número de migración.** El número definitivo se asigna al aplicarla: el siguiente libre en ese momento, según
> `database/migrations/` y `list_migrations` de producción. **No usar el 023**, que está reservado para otra
> migración (estado de iVirtual). Abajo aparece como `NNN`.

## Qué hace

Devuelve, para un alumno, solo las suscripciones a las que se puede enviar. Sigue el mismo criterio que el filtro del
repositorio:

- El alumno tiene fila en `google_authorizations`, con cualquier `status`.
- La suscripción tiene `session_id` de una sesión existente del mismo alumno y del mismo `google_id`.
- Esa sesión tiene `revoked_at is null`. **No** se mira `expires_at`.
- Las filas con `session_id` null quedan fuera.

## Migración propuesta (`NNN_push_deliverable_subscriptions.sql`)

```sql
-- NNN (PROPUESTA; número al aplicarla, nunca 023) - Destinatarios Web Push válidos en una sola consulta.
-- Requiere 008, 009 y 011. Idempotente. No ejecutar sin GO de Julián.
begin;
set local lock_timeout = '5s';

create or replace function public.list_deliverable_push_subscriptions(p_user_id uuid)
returns table (
  id uuid, user_id uuid, session_id text, endpoint text, p256dh text, auth text, user_agent text
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select ps.id, ps.user_id, ps.session_id, ps.endpoint, ps.p256dh, ps.auth, ps.user_agent
  from public.push_subscriptions ps
  join public.google_authorizations ga
    on ga.user_id = ps.user_id
  join public.google_app_sessions s
    on s.id = ps.session_id
   and s.user_id = ps.user_id
   and s.google_id = ga.google_id
   and s.revoked_at is null
  where ps.user_id = p_user_id
$$;

revoke all on function public.list_deliverable_push_subscriptions(uuid) from public, anon, authenticated;
grant execute on function public.list_deliverable_push_subscriptions(uuid) to service_role;

commit;
```

`security invoker` hace que la función corra con los permisos de `service_role`, que ya tiene `select` sobre las tres
tablas (005, 008 y 009). No abre acceso nuevo. `stable` permite que el planificador la trate como una lectura.

### Cambio en el backend, si se aprueba

`listDeliverablePushSubscriptions(userId)`:

1. Sigue llamando primero a la purga ITN-54.
2. Llama a `supabase.rpc("list_deliverable_push_subscriptions", { p_user_id: userId })`.
3. Para distinguir "sin autorización" de "sin suscripciones" (el canal de Classroom devuelve `authorization_revoked`
   o `push_no_subscriptions`), sigue leyendo `google_authorizations`. También se podría devolver un campo
   `authorized` desde la función.
4. Si la respuesta es `PGRST202` (la función no existe: la migración no se aplicó), usa el filtro actual en JS. Así se
   puede desplegar el código antes o después de la migración.
5. Cualquier otro error lanza, y el envío falla cerrado como hoy.

## Pruebas

**En SQL**, sobre una rama de Supabase o una base local, nunca sobre producción. Todo va dentro de `begin … rollback`:

```sql
begin;
-- Alumno A con autorización y tres sesiones: válida, caducada (no revocada) y revocada.
-- Suscripciones de A: válida, caducada, revocada, session_id null, sesión inexistente y sesión de B.
-- Alumno B con autorización, una sesión y una suscripción. Alumno C sin autorización, con una suscripción.
-- (inserts con uuids y endpoints inventados)

select endpoint from public.list_deliverable_push_subscriptions('<A>') order by endpoint;
-- esperado: solo la válida y la caducada
select count(*) from public.list_deliverable_push_subscriptions('<C>');
-- esperado: 0
select count(*) from public.list_deliverable_push_subscriptions('<B>');
-- esperado: 1, sin filas de A
rollback;
```

**En JS**, las mismas pruebas de `backend/tests/services/pushRecipients.test.js` y
`backend/tests/routes/pushSubscribeRace.test.js`, con un handler de `db.rpcHandlers` en el Supabase falso que
aplique el mismo `join`. Se agregan dos casos:

- `PGRST202`: usa el filtro en JS.
- Error de la RPC: falla cerrado, cero llamadas al proveedor.

## Rollback

```sql
-- Rollback de la migración NNN (PROPUESTA).
begin;
drop function if exists public.list_deliverable_push_subscriptions(uuid);
commit;
```

Con el respaldo de `PGRST202`, el backend vuelve solo al filtro en JS. No hace falta revertir código ni se pierden
datos: la función no escribe nada.

## Ventajas sobre el filtro sin migración

- **Una sola instantánea.** Las tres lecturas del filtro en JS ocurren en momentos distintos. El `join` se evalúa en
  una sola sentencia y no puede mezclar el estado de antes y de después de un Desconectar o un logout que ocurra en
  medio. El filtro en JS ya falla hacia el lado seguro en la mayoría de esos intercalados, pero la función lo
  garantiza por construcción.
- **Menos datos y menos viajes.** Hoy el backend lee todas las suscripciones y las sesiones del alumno para
  descartarlas en memoria. Con la función, solo viajan las filas válidas, en una sola llamada.
- **Un solo criterio.** El plan de saneamiento podría usar la misma función (o su `join`) para listar las huérfanas,
  y no habría riesgo de que el SQL de saneamiento y el JS se desalineen.
- **Índices.** El `join` usa `idx_push_subscriptions_user_id` (009), la llave primaria de `google_app_sessions` y la
  de `google_authorizations`.

Desventaja: añade una migración más que aplicar y revertir, y la lógica queda repartida entre SQL y JS (el respaldo).
