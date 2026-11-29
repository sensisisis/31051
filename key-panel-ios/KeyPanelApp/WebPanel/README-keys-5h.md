# Fax Aura — keys de 5 horas

Este paquete corresponde al panel incluido en `sensisisis/31051` y usa el Firebase Realtime Database que ya tiene configurado el proyecto. No usa las tablas de Supabase ni requiere ejecutar los archivos SQL de la raíz.

En el gestor, **5 horas** queda seleccionado por defecto. La expiración se calcula desde el momento de creación de la key (`expiration`, en milisegundos), no desde la activación. El panel conserva las opciones de 1, 7 y 30 días y la duración personalizada.

La app 3105 consulta `keys/{KEY}`. Al activar una key libre, la app guarda un identificador de instalación en el Keychain y enlaza el campo `hwid` mediante una escritura condicional. Después revalida la key al abrir la app, al volver a primer plano y periódicamente mientras permanece activa. Para transferir una licencia, libera el HWID en el panel; el dispositivo anterior quedará bloqueado y la key se debe activar manualmente en el nuevo dispositivo.

## Publicación

Publica el contenido de esta carpeta conservando `index.html` y `assets/` en la misma raíz del sitio, o copia la carpeta `WebPanel` completa al alojamiento estático que ya usas.

## Importante sobre Firebase

No se cambiaron ni se probaron en vivo las reglas de Realtime Database. La activación solo funcionará si las reglas actuales permiten las lecturas y escrituras que ya necesita el panel. La contraseña del panel web es una barrera de interfaz, no una autorización de servidor; las reglas de Firebase deben proteger los datos de producción. La verificación desde el cliente no es una medida antipiratería inviolable.
