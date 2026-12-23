# Reintentos sin duplicar reservas

## Problema
Con mala señal, el teléfono reenvía el pedido y aparecían dos reservas iguales.

## Decisión
Cada pedido lleva una clave única generada en el teléfono. Si el servidor ya la vio, devuelve la reserva original en vez de crear otra.
