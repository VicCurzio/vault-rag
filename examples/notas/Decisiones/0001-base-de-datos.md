# Base de datos: PostgreSQL

## Contexto
La app de reservas de canchas necesita guardar turnos, clubes y pagos, y no permitir que dos personas reserven el mismo horario.

## Decisión
Usamos PostgreSQL. Una restricción de exclusión sobre el rango horario impide los turnos superpuestos en la propia base.

## Alternativas descartadas
MongoDB, porque la regla de superposición quedaba a cargo del código. SQLite, porque varios clubes escriben a la vez.
