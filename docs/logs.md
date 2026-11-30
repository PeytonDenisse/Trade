# Logs de Trade · práctica de Reingeniería de Software

Adaptación de los pasos de la sesión de logs al monolito Trade. No hay pagos ni pasarela en este proyecto: los eventos corresponden a cuentas, solicitudes de servicio, cotizaciones y proveedores.

## Probar la práctica sin tocar Atlas

Desde la carpeta `Trade`, con las dependencias instaladas:

```sh
npm run logs:carga
npm run logs:analizar -- resumen
npm run logs:analizar -- errores
npm run logs:analizar -- lentos
npm run logs:analizar -- logins
npm run logs:analizar -- trazar soporte-solicitud-001
```

`logs:carga` usa el manejador real de la API con un MongoDB temporal, sin leer `.env`. Crea una cuenta ficticia, cuatro accesos fallidos, un acceso correcto, una solicitud, una validación rechazada, un acceso administrativo denegado, un reporte del navegador y un fallo interno simulado por falta de configuración. Guarda los eventos en `logs/app.log`. La primera ejecución puede descargar el binario de MongoDB, igual que `npm test`.

En la demostración, `SLOW_MS=0` solo se usa en el reporte del navegador para verificar el aviso de lentitud. No representa una medición de rendimiento real. No cambies ese umbral en producción por el de la demo.

`trazar soporte-solicitud-001` también muestra el reporte del navegador cuyo `previousRequestId` apunta a esa petición. Los códigos fijos son de la carga; las peticiones normales generan UUID.

## Usar la aplicación y guardar logs locales

```sh
npm run dev:logs
# O, para facilitar la lectura de la terminal:
npm run dev:logs -- --pretty
```

Abre la URL que imprime el servidor y usa Trade normalmente. El wrapper conserva la salida del servidor, extrae los eventos JSON de Trade y los agrega a `logs/app.log`. Con `--pretty`, la terminal muestra el JSON completo con sangría y colores cuando la terminal lo permite. No elimina campos: conserva `time` ISO UTC, `level`, `service`, `msg`, contexto y errores estructurados. Sin `--pretty`, cada evento aparece en una sola línea JSON. El archivo siempre conserva una línea JSON por evento, incluso con `--pretty`. Rota al superar 5 MiB y conserva tres archivos anteriores (`app.log.1` a `.3`). Cada archivo se consulta por separado:

```sh
npm run logs:analizar -- resumen --file logs/app.log.1
npm run logs:analizar -- lentos --ms 2000
```

`npm run dev` también emite los eventos, pero no guarda un archivo. Los archivos de logs se excluyen de Git. Se recomienda conservar los logs de esta práctica siete días y eliminarlos al terminar la evaluación; la rotación limita tamaño, no implementa vencimiento por fecha. No son archivos para publicar o descargar desde la web.

En `.env`, `LOG_LEVEL=info` elige `debug`, `info`, `warn` o `error`; `SLOW_MS=1000` define el aviso de lentitud en milisegundos. Un nivel inválido usa `info`; un umbral inválido usa 1000. En Cloudflare se configuran como variables del Worker.

Para ver todos los niveles durante la práctica, usa `LOG_LEVEL=debug`. Conserva `LOG_LEVEL=info` como opción habitual para producción: los detalles de conexión y consultas generan más volumen. Cambiar el nivel no cambia los datos ni habilita el registro de secretos.

Para usar la página sin saturar la terminal, utiliza `LOG_LEVEL=info`: conserva los eventos del negocio, resúmenes HTTP, advertencias y errores, con su contexto completo. `debug` agrega los pasos internos; las consultas de los helpers generan un resumen al terminar, sin otro evento de inicio. `/api/me` se consulta al arrancar, tras iniciar sesión, al actualizar y después de cambios que afectan el perfil. El arranque se protege frente a la repetición de efectos en desarrollo. La consulta cada cinco segundos solo está activa mientras se muestra el registro propio de proveedor con revisión automática en cola o en proceso; se detiene al cambiar de pantalla, al ocultar la pestaña o al terminar la revisión.

## Estructura de cada evento

```json
{"time":"2026-11-12T23:00:00.000Z","level":"info","service":"trade","msg":"solicitud creada","requestId":"soporte-solicitud-001","userId":"id-interno","serviceRequestId":"id-del-servicio","trade":"Plomería"}
```

Este es un ejemplo ilustrativo del formato, no evidencia de una ejecución. `time` está en ISO UTC. `msg` es un texto fijo; los valores variables van en campos. `requestId` identifica la petición HTTP, mientras `serviceRequestId` identifica la solicitud de trabajo guardada en MongoDB. No deben confundirse.

| Nivel | Uso en Trade |
| --- | --- |
| `debug` | Inicio de petición, comprobación de sesión, conexión/cierre de MongoDB y consultas de los helpers `one`, `all` y `agg`, con duración y cantidad de resultados. Consulta rutinaria de sesión (`GET /api/me`) correcta. Apagado con `info`. |
| `info` | Registro, acceso correcto, cambios de cuenta, recuperación de acceso, archivos, solicitud creada/cancelada/vencida, cotización enviada/aceptada, servicio terminado/completado, reseña, problemas reportados y acciones administrativas. |
| `warn` | Acceso fallido, validación, conflicto o permiso rechazado; petición lenta; revisión automática que requiere atención; reporte del navegador no verificado. |
| `error` | Fallo inesperado de la operación, base de datos o proceso automático. |

Cada petición termina con `request completado`, con `method`, `path`, `status` y `duracion_ms`. Los estados 4xx son `warn`, los 5xx son `error`; los éxitos son `info`, salvo la consulta rutinaria de sesión. Una petición exitosa también puede emitir `request lento`: consultar solo errores no detecta ese caso.

Cada evento dentro de la petición hereda `requestId`, `method` y `path`; después de resolver la cuenta, también `userId` y `role`. Las rutas con identificadores privados se normalizan y no se registran parámetros de consulta. La cotización incluye `amount` y `currency: MXN`; los cambios de estado incluyen el estado anterior y nuevo. Los archivos incluyen tipo, MIME, tamaño e identificador, sin su nombre ni contenido. Los cambios de cuenta indican qué campos se modificaron, sin copiar sus valores. Las consultas registran operación, colección, tiempo y cantidad, nunca filtros ni documentos; las operaciones directas que no pasan por esos helpers quedan representadas por sus eventos de negocio y el resumen HTTP.

Los accesos fallidos usan códigos concretos (`ACCOUNT_NOT_FOUND`, `INVALID_CREDENTIALS`, `ACCOUNT_DISABLED`), conservando la respuesta genérica de credenciales al cliente cuando corresponde. Otros rechazos llevan códigos de autenticación, permiso, validación, conflicto o registro duplicado. Una validación esperada no agrega un stack; los fallos inesperados sí incluyen `error.name`, `error.message`, `error.stack` y `error.code` cuando existe.

## Identificador y errores

`AsyncLocalStorage` conserva el contexto a través de `await` y lo aísla entre peticiones concurrentes. Se acepta `x-request-id` solo con 1–80 letras ASCII, números, guiones o guiones bajos; en otro caso se genera un UUID. La respuesta siempre devuelve `x-request-id`. Los errores internos incluyen `codigoDeSoporte` y el cliente lo añade al mensaje visible. Se registra el objeto `Error` con `name`, `message` y `stack` en el punto donde se maneja; el resumen HTTP no repite el objeto.

Se identifican las validaciones con `ValidationError` para conservar el 400. Los fallos inesperados reciben 500, mensaje genérico y código de soporte. No se devuelve al navegador el mensaje interno del driver de MongoDB.

## Datos y navegador

La instrumentación selecciona identificadores y códigos; no registra cuerpos, cookies, contraseñas, correos, documentos INE, CURP ni coordenadas. El logger agrega redacción recursiva por nombre de campo, oculta URI de MongoDB, correos y patrones comunes de credenciales en texto, limita tamaño/profundidad y soporta ciclos y `bigint`. Ninguna expresión regular garantiza detectar un secreto escrito bajo cualquier nombre: al añadir eventos, selecciona solo los campos necesarios. Un fallo al serializar o escribir no interrumpe la operación.

El componente global captura `error` y `unhandledrejection`; envía hasta diez reportes por montaje de la página. El servidor exige origen coincidente, JSON, máximo 8 KiB leídos y diez reportes por petición, incluso sin `Content-Length`. Acepta una lista de campos: tipo de evento, clase de error permitida (`TypeError`, `ReferenceError`, etc.), nombre del archivo JavaScript, página normalizada, línea/columna y último `x-request-id` observado. No guarda mensajes ni stacks arbitrarios del navegador porque podrían contener valores de formularios e información de identificación. Una ruta de recuperación se registra como `/restablecer/:id`, sin su enlace secreto. El reporte se marca `source: browser` y se trata como información no verificada. El endpoint no requiere MongoDB. Estos límites no son una protección distribuida contra abuso.

El `previousRequestId` señala la última respuesta leída por el cliente común, también usado en cargas de archivos; con peticiones paralelas es una pista temporal y no prueba de causalidad. Los procesos en cola registran `jobId` para relacionar su trabajo; el Worker de revisión genera un contexto propio por mensaje y registra inicio, intentos, resultado, duración y reintentos. Una ejecución fuera de la petición HTTP no hereda su `requestId`.

La bitácora administrativa existente (`audit_log` en MongoDB) continúa siendo el historial funcional. Los logs técnicos son otra salida para diagnóstico; no contienen los nombres o detalles personales de esa bitácora.

## Producción y evidencia para entregar

En Workers la aplicación escribe JSON con `console.log`, equivalente a la salida que recoge la plataforma. El archivo local lo escribe el wrapper de desarrollo; el Worker no intenta escribir a disco. Para consultar o conservar logs desplegados se necesita la captura/retención configurada en el alojamiento, o exportarlos a un recolector. Este cambio no publica la aplicación ni activa retención o alertas en Cloudflare.

Ejecuta `npm test`, `npm run typecheck` y `npm run build`. Las pruebas de logs comprueban niveles, formato, redacción, errores, datos circulares, aislamiento concurrente, contexto HTTP, códigos de soporte, límites del endpoint, diagnóstico permitido del navegador y conservación de todos los campos en `--pretty`. El recorrido integrado también comprueba eventos e importes reales de cotización y ausencia de credenciales o datos INE en los logs.

Para tu informe de una página: describe la línea de tiempo, causa, impacto, evidencia y acciones. Cita los `requestId` de tu ejecución y copia sus líneas desde `trazar`. No uses los incidentes de pagos de la tienda como si hubieran ocurrido en Trade. Puedes proponer estas alertas, aún sin automatizar: cuatro `login fallido` por `userId` en cinco minutos para cuentas conocidas; tres respuestas 5xx en cinco minutos o cinco `request lento` en diez minutos. Los intentos con correos inexistentes se pueden contar globalmente; no se conserva el correo que intentaron.
