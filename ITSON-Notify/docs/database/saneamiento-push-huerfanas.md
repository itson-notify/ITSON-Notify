# Saneamiento de suscripciones Web Push no válidas

Desde el filtro de destinatarios (`listDeliverablePushSubscriptions`), los dos canales push (calificaciones y
tareas de Classroom) solo envían a las suscripciones **válidas**:

- El alumno tiene fila en `google_authorizations`, con cualquier `status`.
- El `session_id` es una sesión existente del mismo alumno y del mismo `google_id`, con `revoked_at is null`.
  No se mira `expires_at`: el Push sigue llegando cuando la sesión caduca a las 24 h.

Las demás filas ya no reciben envíos nuevos, pero **no se borran solas**: ocupan la tabla y bloquean el endpoint
(`unique (endpoint)`) hasta que el mismo navegador vuelva a suscribirse. Este plan las cuenta y, con autorización,
las borra.

Nada de este documento se ha ejecutado. Requiere las migraciones 008, 009 y 011.

## De dónde salen

| Categoría | Origen |
| --- | --- |
| `sin_autorizacion` | Desconectar antes de este cambio, que conservaba el Push a propósito; un fallo del barrido final de Desconectar (`push_disconnect_final_cleanup_failed`) o del compensatorio del alta (`push_subscription_compensation_failed`). |
| `sin_session_id` | Filas legacy: la 009 agregó `session_id` con `add column` después de crear la tabla, así que una suscripción hecha antes quedó en null. Desde entonces el backend siempre guarda `session_id`. No se ha comprobado si hay filas así en producción: el conteo de abajo lo dice. |
| `sesion_inexistente` | `session_id` de una sesión borrada: un logout normal (cuya limpieza Push falló por `endpoint`), un Desconectar con fallo o una sesión de otro alumno o de otro `google_id`. |
| `sesion_revocada` | Logout con limpieza fallida que la purga ITN-54 aún no procesó. La purga previa al envío las borra. |

**Consecuencia para `sin_session_id`:** el dispositivo deja de recibir avisos aunque el alumno siga conectado, y Ajustes
no lo avisa. Para volver a recibirlos, el alumno tiene que desactivar y volver a activar las notificaciones en ese
dispositivo. El nuevo alta liga el endpoint a su sesión actual. El frontend no vuelve a suscribirse solo.

## a) Consulta de solo lectura

Sin datos personales: ni `user_id`, ni `endpoint`, ni llaves, ni `user_agent`.

```sql
-- SOLO LECTURA. Conteo por categoría.
with clasificadas as (
  select ps.id, ps.user_id, ps.created_at, ps.updated_at,
    case
      when ga.user_id is null then 'sin_autorizacion'
      when ps.session_id is null then 'sin_session_id'
      when s.id is null then 'sesion_inexistente'
      when s.revoked_at is not null then 'sesion_revocada'
      else 'valida'
    end as categoria
  from public.push_subscriptions ps
  left join public.google_authorizations ga on ga.user_id = ps.user_id
  left join public.google_app_sessions s
    on s.id = ps.session_id and s.user_id = ps.user_id and s.google_id = ga.google_id
)
select categoria, count(*) as suscripciones, count(distinct user_id) as alumnos
from clasificadas
group by categoria
order by categoria;

-- SOLO LECTURA. Listado de las no válidas: id de la fila, fechas y categoría.
-- (misma CTE "clasificadas")
select id, created_at, updated_at, categoria
from clasificadas
where categoria <> 'valida'
order by categoria, updated_at;
```

## b) Borrado

> **NO EJECUTAR sin GO de Julián.** Solo en la base que él indique, con la persona que ejecuta y él presentes.

Julián decide qué categorías se borran:

- `sin_autorizacion`, `sesion_inexistente` y `sesion_revocada` no vuelven a ser válidas por sí solas: una sesión
  nueva tiene otro id, y solo un alta nueva del mismo endpoint reasigna la fila.
- `sin_session_id` incluye dispositivos de alumnos conectados. Borrarlas no cambia lo que reciben hoy (ya no
  reciben nada), pero sí quita la fila. **Decisión pendiente de Julián:** borrarlas o dejarlas hasta que se
  resuscriban.

### Antes

1. Confirmar que el backend con el filtro ya está desplegado.
2. Correr el **conteo** de (a) y anotar el número por categoría.
3. Confirmar que hay copia de seguridad reciente del proyecto.

### Sentencia

```sql
-- NO EJECUTAR sin GO de Julián.
begin;
set local lock_timeout = '5s';

delete from public.push_subscriptions ps
where ps.id in (
  select ps2.id
  from public.push_subscriptions ps2
  left join public.google_authorizations ga on ga.user_id = ps2.user_id
  left join public.google_app_sessions s
    on s.id = ps2.session_id and s.user_id = ps2.user_id and s.google_id = ga.google_id
  where ga.user_id is null                         -- sin_autorizacion
     or (ps2.session_id is not null and s.id is null) -- sesion_inexistente
     or s.revoked_at is not null                   -- sesion_revocada
     -- or ps2.session_id is null                  -- sin_session_id: solo si Julián lo autoriza
)
returning ps.id;

-- Revisar que el número de filas devueltas sea la suma de las categorías autorizadas
-- (o menor, si alguien se reconectó o se resuscribió entretanto).
-- Si es mayor o algo no cuadra: rollback;
-- Si cuadra: commit;
```

El criterio se vuelve a evaluar dentro del `delete`, así que una fila que se vuelva válida entre el conteo y el
borrado (por ejemplo, porque el mismo endpoint se volvió a suscribir con una sesión nueva) queda fuera.

### Después

1. Correr otra vez el **conteo**: las categorías borradas deben dar `0` y `valida` debe ser igual que antes.
2. Revisar en los logs del backend:
   - Que no aparezcan `push_subscription_compensation_failed` ni `push_disconnect_final_cleanup_failed` nuevos.
   - `push_recipients_filtered` (con `count`) debería bajar.

Los avisos que ya habían salido hacia el servicio push del navegador antes del borrado pueden llegar de todos modos:
borrar la suscripción solo impide envíos nuevos.

## Alternativas atómicas (no implementadas)

- **Alta y Desconectar en funciones SQL.** El alta tomaría la sesión con `for share` y haría el upsert en la misma
  transacción. Desconectar borraría autorización, sesiones y Push juntos. Requiere migración.
- **Destinatarios válidos en una sola consulta.** Ver
  [la propuesta de función SQL](propuesta-push-destinatarios-validos.md).
