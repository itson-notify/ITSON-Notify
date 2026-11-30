# Saneamiento de suscripciones Web Push huérfanas

Suscripciones en `push_subscriptions` de alumnos **sin autorización de Google ni sesión activa**. Pueden venir de:

- Desconectar antes de este cambio, que conservaba el Push a propósito.
- Un fallo del barrido final de Desconectar (`push_disconnect_final_cleanup_failed`).
- Un fallo del borrado compensatorio del alta (`push_subscription_compensation_failed`).

La purga previa al envío no las borra (solo toca sesiones marcadas con `revoked_at`), así que siguen recibiendo
avisos hasta que el endpoint responda 404/410.

Nada de este documento se ha ejecutado. Requiere las migraciones 008, 009 y 011.

## Criterio

Una suscripción es huérfana si su `user_id`:

1. no tiene fila en `google_authorizations`, **y**
2. no tiene ninguna sesión en `google_app_sessions` con `revoked_at is null` y `expires_at > now()`.

No se usa "sin sesión activa" por sí solo: las sesiones caducan a las 24 h y el Push de un alumno conectado debe
seguir llegando aunque no haya abierto la app.

## a) Consulta de solo lectura

Sin datos personales: ni `user_id`, ni `endpoint`, ni llaves, ni `user_agent`.

```sql
-- SOLO LECTURA. Conteo.
select count(*)                   as suscripciones,
       count(distinct ps.user_id) as alumnos
from public.push_subscriptions ps
where not exists (select 1 from public.google_authorizations ga where ga.user_id = ps.user_id)
  and not exists (select 1 from public.google_app_sessions s
                  where s.user_id = ps.user_id and s.revoked_at is null and s.expires_at > now());

-- SOLO LECTURA. Listado: id de la fila, fechas y si tenía sesión ligada.
select ps.id,
       ps.created_at,
       ps.updated_at,
       (ps.session_id is null) as sin_session_id
from public.push_subscriptions ps
where not exists (select 1 from public.google_authorizations ga where ga.user_id = ps.user_id)
  and not exists (select 1 from public.google_app_sessions s
                  where s.user_id = ps.user_id and s.revoked_at is null and s.expires_at > now())
order by ps.updated_at;
```

## b) Borrado

> **NO EJECUTAR sin GO de Julián.** Solo en la base que él indique, con la persona que ejecuta y él presentes.

### Antes

1. Confirmar que el backend con este cambio ya está desplegado. Si no, Desconectar seguiría dejando filas nuevas.
2. Correr el **conteo** de (a) y anotar `suscripciones` (N) y `alumnos`.
3. Anotar el total de la tabla y el de los alumnos que **sí** tienen autorización, que no debe cambiar:

   ```sql
   select count(*) as total from public.push_subscriptions;
   select count(*) as con_autorizacion
   from public.push_subscriptions ps
   where exists (select 1 from public.google_authorizations ga where ga.user_id = ps.user_id);
   ```

4. Confirmar que hay copia de seguridad reciente del proyecto.

### Sentencia

```sql
-- NO EJECUTAR sin GO de Julián.
begin;
set local lock_timeout = '5s';

delete from public.push_subscriptions ps
where not exists (select 1 from public.google_authorizations ga where ga.user_id = ps.user_id)
  and not exists (select 1 from public.google_app_sessions s
                  where s.user_id = ps.user_id and s.revoked_at is null and s.expires_at > now())
returning ps.id;

-- Revisar que el número de filas devueltas sea N (o menor, si algún alumno se reconectó entretanto).
-- Si es mayor que N o algo no cuadra: rollback;
-- Si cuadra: commit;
```

El criterio se vuelve a evaluar dentro del `delete`, así que un alumno que se reconecte entre el conteo y el
borrado (y vuelva a tener autorización) queda fuera.

### Después

1. Correr otra vez el **conteo** de (a): debe dar `0`.
2. El total de la tabla debe ser el de antes menos las filas borradas.
3. `con_autorizacion` debe ser igual al de antes.
4. Revisar en los logs del backend que no aparezcan `push_subscription_compensation_failed` ni
   `push_disconnect_final_cleanup_failed` nuevos. Si aparecen, volver a correr el conteo.

Los avisos que ya habían salido hacia el servicio push del navegador antes del borrado pueden llegar de todos modos:
borrar la suscripción solo impide envíos nuevos.

## Alternativa atómica (no implementada)

La solución realmente atómica requiere una migración, por eso no se aplica:

- **Alta en una función SQL.** Una función `save_push_subscription(p_session_id, p_user_id, …)` que, en una sola
  transacción, hiciera `select … from google_app_sessions where id = p_session_id and revoked_at is null and
  expires_at > now() for share` y, solo si existe, el upsert en `push_subscriptions`. El `for share` bloquea el
  borrado de esa sesión hasta el commit del alta.
- **Desconectar en otra función SQL.** Una función `disconnect_classroom(p_user_id, p_google_id)` que borrara en
  la misma transacción la autorización (con cascada a las sesiones) y las suscripciones del alumno.

Con eso, un alta queda serializada antes de Desconectar (y su fila se borra) o después (y no encuentra la sesión), sin
re-chequeo ni compensación. Otra opción equivalente es una llave foránea `push_subscriptions.session_id →
google_app_sessions(id) on delete cascade`, pero choca con las filas de `session_id` null y con el logout, que marca
la sesión en lugar de borrarla.
