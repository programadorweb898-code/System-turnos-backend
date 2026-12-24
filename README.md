# System Turnos Backend

Backend del sistema multi-tenant de gestión y reserva de turnos.

## Estado

Proyecto en desarrollo.

## Puesta en marcha

Requiere **Node 22.9 o superior** (los scripts usan `--env-file-if-exists`).
`.env` se carga solo, pero es opcional: en despliegue las variables llegan por el
entorno. El proyecto no usa `dotenv`.

```bash
cp .env.example .env   # completar DATABASE_URL y JWT_SECRET
npm run build
npm run migration:run
npm start
```

`JWT_SECRET` se genera con `openssl rand -base64 48`. La app arranca sin él, pero
responde 500 en toda ruta autenticada hasta que exista.

### Desarrollo

```bash
npm run dev         # build + node --watch sobre dist/
npm run dev:build   # en otra terminal: tsc -w
```

Los entrypoints corren sobre `dist/`, no con `tsx`: tsx no emite la metadata de
decoradores que TypeORM necesita para mapear las entidades.

### Endpoints de estado

| Ruta | Uso |
| --- | --- |
| `GET /health` | Liveness. No toca la base: si responde, el proceso está vivo. |
| `GET /health/ready` | Readiness. Consulta la base; 503 si no responde. |

`/health/ready` solo comprueba conectividad, no el esquema. Si las migraciones no
están aplicadas responde 200 y el primer login falla con
`relation "users" does not exist`.

## Registro público de negocios

`POST /api/v1/auth/register` crea el negocio y su administrador en una única
transacción, con el negocio en estado `draft`. No requiere sitio web ni token.
Ejemplo de entrada:

```json
{
  "businessName": "Barbería de ejemplo",
  "email": "admin@example.com",
  "password": "una-clave-segura",
  "timezone": "America/Argentina/Buenos_Aires"
}
```

El campo opcional `slug` admite letras minúsculas, números y guiones; si no
se envía se genera un identificador a partir del nombre y un sufijo aleatorio.
La respuesta `201` contiene `business: { id, name, slug, timezone, status }`
y `user: { id, email, tenantId, role }`, sin contraseña ni hash. Después el
administrador inicia sesión en `POST /api/v1/auth/login`.

Devuelve `400 INVALID_REQUEST` para datos inválidos o campos desconocidos,
`409 REGISTRATION_CONFLICT` para email/slug duplicados y `429 RATE_LIMIT_EXCEEDED`
al superar cinco intentos de registro por IP en quince minutos. No confía en
roles ni tenant IDs suministrados por el solicitante. La verificación de email
para activar WhatsApp queda pendiente de la etapa del canal; este registro no
envía correos ni activa un negocio.

## Alta mediante la CLI (bootstrap)

El comando `bootstrap:admin` conserva el alta manual de negocio y administrador,
con la misma transacción que el registro público.

```bash
npm run build          # el comando corre sobre dist/
npm run bootstrap:admin
```

Requiere en el entorno las variables `BOOTSTRAP_BUSINESS_NAME`,
`BOOTSTRAP_BUSINESS_SLUG`, `BOOTSTRAP_TIMEZONE`, `BOOTSTRAP_ADMIN_EMAIL` y
`BOOTSTRAP_ADMIN_PASSWORD` (mínimo 12 caracteres). El slug y el email tienen que
estar libres: el comando falla si ya existen, en lugar de sobrescribir datos en
uso. El negocio queda en estado `draft`, pendiente de publicación desde el panel.

## Configurador de agenda (onboarding)

Disponible sólo para administradores autenticados de un negocio en estado
`draft`, sin recursos de agenda ni integraciones previos. Se crea un borrador
independiente por usuario y tenant. No se modifica la agenda durante el chat.

- `POST /api/v1/admin/onboarding/chat`: enviar
  `{"message":"Trabajo de lunes a sábado ...","conversationId":"<uuid opcional>"}`.
  Devuelve `assistantMessage, conversationId, draftVersion, draft, missingFields,
  validationErrors`. Si se omite conversationId se inicia o retoma el borrador
  del administrador. Cada respuesta válida aumenta la versión; continuar editando
  no aplica cambios. Límite: diez chats/minuto por administrador.
- `POST /api/v1/admin/onboarding/confirm`:
  `{"conversationId":"<uuid>","draftVersion":3,"idempotencyKey":"<clave única del intento>"}`.
  Aplica exclusivamente la versión vigente completa. Devuelve
  `{applied:true,conversationId,draftVersion,tenantId,status:"draft",activationRequirements:[...]}`.
  Repetir la misma versión y clave devuelve el resultado original; otra clave
  tras aplicar devuelve 409. El negocio **no** queda publicado.

Campos de borrador (parciales durante el chat): `name`, `rubro`, `timezone`,
`services:[{name,duration,description?,price?}]` (duración en minutos, precio
como texto informativo), `professionals:[{name,serviceNames:[]}]`,
`businessHours:[{dayOfWeek,startTime,endTime}]` (domingo 0, HH:mm;
descansos como franjas independientes),
`blockedTimes:[{startsAt,endsAt,reason?,professionalName?}]` (ISO con offset
explícito), `maxDailyAppointments`, `minimumBookingNoticeHours`,
`appointmentIntervalMinutes`, `cancellationPolicy` y `customerFields`
(`name`, `phone`, `notes` opcional). Precio, política y datos deseados son
**metadata informativa**, todavía no aplican reglas de cancelación, cobro o
captura de datos. Tras confirmar, `onboardingProfile` es visible en el
recurso administrativo del tenant, no editable directamente por PATCH.

Un borrador incompleto/inválido devuelve 400 `INCOMPLETE_DRAFT` al confirmar.
Una conversación de otro usuario/negocio devuelve 404. Una versión obsoleta,
cambio del negocio después de comenzar o agenda con datos previos devuelve
409 `ONBOARDING_CONFLICT`. Este incremento no sobreescribe agenda existente;
las ediciones posteriores se realizan desde el panel. La creación de servicios,
profesionales, asignaciones, horarios y bloqueos es atómica con las reglas
del negocio y la confirmación.

### Proveedor IA opcional

Sin proveedor configurado, el endpoint de chat devuelve 503
`ONBOARDING_PROVIDER_UNAVAILABLE` (no hay llamadas externas). Para habilitar
explícitamente un proveedor compatible con Chat Completions, configurar
`ONBOARDING_AI_PROVIDER=openai-compatible` y los valores propios
`ONBOARDING_AI_BASE_URL` (base HTTPS, por ejemplo la URL /v1 del proveedor),
`ONBOARDING_AI_MODEL` (modelo con salida JSON) y `ONBOARDING_AI_API_KEY`
por variables de entorno. No pegar claves en el repositorio ni en el chat.
Se limita el tamaño de la entrada/salida, se usa timeout de 20 segundos,
y no se siguen redirecciones. Se envía únicamente el borrador, mensaje y
hasta 12 mensajes previos; no IDs de usuario/tenant, secretos ni acceso a
herramientas. No ingresar credenciales, datos de clientes ni información
clínica. Revisar privacidad, retención/borrado de borradores, cuotas del
proveedor y habilitación de canal antes de uso comercial.

Las pruebas inyectan `createApp({onboardingProvider: mock})`, con un proveedor
determinístico que devuelve `{assistantMessage,draft}`. No usan APIs ni
credenciales reales.

## Herramientas internas del recepcionista

El adaptador `ReceptionistBookingService` sólo recibe una identidad verificada
por el adaptador de canal confiable: `tenantId,channel,customerKey,phone`.
No tiene acceso a credenciales administrativas ni se expone directamente por
HTTP. No debe aceptar la identidad desde mensajes de texto o parámetros del
modelo. Los canales futuros requieren su propia autenticación; esto no
habilita WhatsApp ni envía mensajes.

- `getBusiness(ctx)`, `listServices(ctx)`, `getAvailability(ctx,{serviceId,date,professionalId?})`
  ofrecen información de un negocio publicado y disponibilidad real;
  precio opcional es informativo, si fue configurado.
- `listMyAppointments(ctx)` devuelve hasta 100 turnos propios (más recientes
  por inicio primero), sin teléfono ni notas de clientes. Se identifica la
  propiedad exclusivamente por tenant + canal + identidad vinculada al crear,
  nunca por coincidencia de teléfono; turnos legados no se adoptan.
- `execute(ctx,action,operationId)` requiere UUID estable por operación
  confirmada. Acciones `{kind:"book",serviceId,professionalId?,startAt,customerName}`,
  `{kind:"cancel",appointmentId}`, `{kind:"reschedule",appointmentId,startAt,professionalId?}`.
  Se reutilizan las reglas del motor de turnos. Reprogramar sin profesional
  conserva el anterior. Nuevas reservas/reprogramaciones requieren negocio
  publicado; las cancelaciones de turnos propios siguen admitidas si el
  negocio se despublicó y la reserva admite cambios. La política textual
  de cancelación y el precio aún no se aplican como reglas de cobro/gestión.
- La operación, vínculo de identidad y ledger se guardan de forma atómica.
  Repetir UUID y payload equivalente dentro del mismo tenant/canal/cliente
  devuelve el resultado original sin duplicar; reutilizarlo con otros datos
  devuelve 409. Turnos propios no disponibles/ajenos no filtran información.
  Los cambios de cliente guardan actor canal + clave de cliente, sin fingir
  un administrador. Las mutaciones manuales conservan su actor UUID.
- Los errores de dominio están tipados mediante `ReceptionistBookingError`
  con `status,code,message` seguros; fallas inesperadas devuelven 503 sin
  detalles sensibles. Las pruebas ejecutan operaciones ficticias únicamente
  en PostgreSQL aislado, sin proveedor de IA o mensajería.

## Recepcionista conversacional (P4, simulador)

La ruta POST /api/v1/admin/receptionist/simulate está deshabilitada por defecto y no existe en producción. Para experimentar localmente con un negocio ficticio publicado y una base aislada, aplicar las migraciones de pruebas y activar explícitamente `RECEPTIONIST_SIMULATION_ENABLED=true`. Requiere JWT administrativo; el tenant se deriva del usuario autenticado. El remitente sintético y su teléfono de prueba se fijan en la conversación; no se envía ningún mensaje real.

```json
{
  "customerRef": "cliente-prueba",
  "phone": "+5491100000000",
  "messageId": "99fce492-9d08-41cc-bbfa-fafe5f706da7",
  "input": { "kind": "text", "text": "¿Tenés turno para corte mañana?" }
}
```

Para simular entrada de voz usar `{"kind":"audio_transcript","text":"confirmo","confidence":0.95}`; el audio real y la transcripción/síntesis del canal se integrarán en P5. La respuesta contiene texto y audioText idénticos. La conversación crea una propuesta concreta, pero ninguna operación se ejecuta hasta un nuevo evento que confirme inequívocamente. Confirmaciones ambiguas u audio con confianza insuficiente no modifican la agenda. Los límites y horarios se validan en el Booking Engine; los turnos propios se autorizan por identidad de canal, nunca por coincidencia del teléfono. Los eventos reintentados con el mismo ID no duplican cambios.

La interpretación real se habilita mediante variables de servidor `RECEPTIONIST_AI_PROVIDER=openai-compatible`, `RECEPTIONIST_AI_BASE_URL` (HTTPS), `RECEPTIONIST_AI_MODEL` y `RECEPTIONIST_AI_API_KEY`. Sin proveedor habilitado devuelve 503; no hay llamadas a proveedores por defecto. Las pruebas inyectan un intérprete determinístico sin gastar créditos. No confundir estas pruebas con una conversación de WhatsApp real.

Prueba integrada `src/modules/receptionist/receptionist.combined.integration.test.ts`: HTTP real con motor y PostgreSQL aislados, cliente simulado, confirmación de texto/audio, repetición de evento, disputa del mismo horario, aislamiento, reprogramación y cancelación. Ejecutar con el flujo estándar de CI y una DB local de prueba migrada. No ejecutar contra datos productivos.

## WhatsApp Business Cloud API y voz (P5)

**Estado: implementación de desarrollo.** El adaptador usa el canal oficial
Meta, no WhatsApp Web. Está apagado por defecto y no se monta en producción,
ni ejecuta el worker allí. No se activó un número, no se hicieron envíos
reales ni se consumieron créditos para las pruebas.

### Configuración para una prueba futura autorizada

1. Crear/usar una app de Meta Business con WhatsApp Cloud API y un número
   de prueba. Validar que cada cuenta WABA y número pertenezcan al negocio.
   No migrar ni desconectar un WhatsApp existente sin revisar elegibilidad
   para coexistencia. Embedded Signup del propietario se implementará aparte.
2. En entorno aislado con HTTPS, DB de prueba migrada y motor P4 configurado,
   establecer `WHATSAPP_ENABLED=true`, `WHATSAPP_VERIFY_TOKEN` (un secreto
   aleatorio propio, distinto del App Secret), `WHATSAPP_APP_SECRET` y
   `WHATSAPP_ACCOUNTS_JSON`. Este último es un array **sólo de servidor**:
   cada elemento contiene `tenantId` (UUID existente), `phoneNumberId`,
   `wabaId`, `accessToken` (válido para dicho número), `graphVersion`
   (versión soportada de Graph API) y `verified:true` después de confirmar
   la titularidad. Una cuenta WABA y un número distintos por negocio P5.
   No aceptar este JSON ni credenciales desde el cliente/modelo.
3. En Meta configurar callback HTTPS `/api/v1/webhooks/whatsapp` con el
   verify token y suscripción a mensajes. GET verifica el desafío; POST
   autentica HMAC en el **cuerpo original**. Los eventos entran en cola de
   PostgreSQL antes de responder 200; el worker del servidor procesa luego.
4. Configurar el intérprete de recepción P4 (`RECEPTIONIST_AI_*`). Para voz
   opcional, `WHATSAPP_AUDIO_ENABLED=true` y `WHATSAPP_AUDIO_BASE_URL`,
   `WHATSAPP_AUDIO_API_KEY`, `WHATSAPP_AUDIO_STT_MODEL`,
   `WHATSAPP_AUDIO_TTS_MODEL`, `WHATSAPP_AUDIO_VOICE` de un proveedor con
   endpoints compatibles de transcripción y síntesis; URL HTTPS con /v1.
   No se presume ninguna suscripción ni modelo gratuito. La compatibilidad
   contractual de proveedor real debe probarse antes de activar.
5. Enviar desde el cliente de prueba (sólo después de autorizar) una
   consulta de horarios, elegir una opción, confirmar por texto y revisar
   agenda. Para voz, repetir con nota Ogg Opus mono. No se guardan binarios
   locales; límites de 5 MiB, 120 s. La voz se transcribe sin confianza
   calibrada cuando el proveedor no la devuelve: permite consultas y
   propuestas, pero la confirmación debe ser por texto. Si voz falla,
   la respuesta escrita sigue disponible y no se revierte un turno válido.

El envío es sólo respuesta a mensajes entrantes, dentro de la ventana de
atención; no incluye mensajes masivos, recordatorios, campañas, plantillas o
llamadas telefónicas. No se garantiza entrega exactamente una vez tras un
fallo remoto ambiguo. El estado incierto queda registrado, no se reenvía a
ciegas. No imprimir payloads, tokens, audio ni errores crudos en los logs.

Referencias oficiales: [Meta WhatsApp Business Platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview),
[Meta Webhooks](https://developers.facebook.com/docs/graph-api/webhooks/getting-started),
[Meta Media](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media).

## Prueba aislada con Twilio WhatsApp Sandbox (opcional)

El adaptador experimental no sustituye Meta ni reutiliza su cola, tokens o
propiedad de turnos. Está apagado por defecto y no se monta en producción.
Sólo admite un tenant de prueba publicado y un número personal de prueba que
haya ingresado al Sandbox. No vincular un negocio real ni utilizar una BD de
producción. La prueba automatizada no usa cuentas, tokens ni envíos reales.

1. En una base PostgreSQL **de pruebas**, compilar y ejecutar migraciones:
   `npm run build && npm run migration:run`. Crear/configurar el tenant de
   prueba con servicios, profesionales y disponibilidad (publicado).
2. Configurar las variables indicadas en `.env.example` en el servidor de
   prueba; `TWILIO_SANDBOX_ENABLED=true`, `TWILIO_SANDBOX_TENANT_ID` (UUID),
   Account SID y Auth Token del Sandbox, número Sandbox y número participante
   en formato `whatsapp:+<E164>`. El receptor está limitado a ese número.
   La IA de recepción usa las variables `RECEPTIONIST_AI_*` ya existentes.
3. En la consola Sandbox, configurar **When a message comes in**, método POST,
   exactamente `https://<host-de-prueba>/api/v1/webhooks/twilio-sandbox`.
   Asignar la misma URL literal a `TWILIO_SANDBOX_WEBHOOK_URL`, sin query ni
   fragmento. No se reconstruye desde Host ni X-Forwarded-*.
4. El webhook verifica todos los parámetros form y la firma estándar HMAC-SHA1
   con el Auth Token, AccountSid/To/From y MessageSid. Devuelve TwiML vacío tras
   persistir el evento. El worker encola la respuesta de recepción y realiza
   su envío REST al único número autorizado; no reintenta envíos inciertos.
   El código de confirmación de una propuesta es exclusivo de su mensaje:
   `confirmo <código>` por texto. No se ejecuta un simple `confirmo` porque
   Twilio no aporta un timestamp firme del mensaje en este webhook.
5. Audio entrante (opcional): `TWILIO_SANDBOX_AUDIO_ENABLED=true` y variables
   STT explícitas. Sólo OGG/Opus autenticado, hasta 5 MiB/120 s, ruta media
   exacta de la cuenta/mensaje, HTTPS api.twilio.com sin redirecciones.
   Si Twilio entrega el archivo mediante redirect o el proveedor falla, se
   pide texto. La transcripción no inventa confianza y nunca confirma una
   mutación. Respuesta sólo textual; voz de salida pendiente de mecanismo
   de publicación temporal autenticada/firmada del medio. No se cambia Meta.

`sent` significa aceptación por API, no entrega confirmada al teléfono.
El límite local de 24 h mide desde recepción del webhook; Twilio hace cumplir
su propia ventana. No se implementaron plantillas, mensajes iniciados por el
negocio, callbacks de estado ni recuperación manual de envíos inciertos.
El historial `twilio_sandbox_inbox` permanece en PostgreSQL; aplicar política
explícita de retención antes de cualquier uso fuera de pruebas. Costos y
restricciones reales del Sandbox dependen de Twilio; no se garantiza gratuidad.

Fuentes oficiales: [Sandbox](https://www.twilio.com/docs/whatsapp/sandbox),
[seguridad de webhooks](https://www.twilio.com/docs/usage/webhooks/webhooks-security),
[webhook de mensajes](https://www.twilio.com/docs/messaging/guides/webhook-request),
[WhatsApp API](https://www.twilio.com/docs/whatsapp/api),
[medios](https://www.twilio.com/docs/whatsapp/tutorial/send-and-receive-media-messages-whatsapp-nodejs).

### Barbería ficticia aislada en Render Free

Usar una BD **nueva** PostgreSQL llamada `turnos_sandbox_demo` (sufijo opcional
`_alfanumerico`). Nunca reutilizar una base real. El preparador requiere
`TWILIO_SANDBOX_DEMO_ONLY=true`, `NODE_ENV=development`, `DATABASE_URL`
dedicada y `WHATSAPP_ENABLED=false`. Sólo expone GET /health, /health/ready
y POST del webhook firmado; el resto devuelve 404. No crea usuario admin.

Render Web Service Free, rama feature/twilio-sandbox, auto-deploy OFF:
- Build: `npm ci --include=dev && npm run build`
- Start: `npm run demo:prepare && npm start`
- Health: `/health/ready`
- Node 22+, PORT asignado por Render, JWT_SECRET aleatorio generado en el gestor
  de secretos (requisito backend, no da acceso al panel en modo demo).
- `TWILIO_SANDBOX_ENABLED=false` hasta completar configuración autorizada.
- Para activar Twilio, usar tenant ID `4ae5c126-5734-4a85-9038-6fd891b8976d`,
  variables Twilio de arriba y URL literal `https://<servicio>.onrender.com/api/v1/webhooks/twilio-sandbox`
  (origen RENDER_EXTERNAL_URL de Render). Activar IA/STT por variables explícitas;
  sin proveedor configurado no hay llamadas ni gastos de IA.

El seed rechaza otra BD u otro tenant, corre migraciones y crea una barbería
ficticia, tres servicios, dos profesionales, horario diario recurrente
09:00–18:00 ART, turnos cada 15 min y anticipación 0. Idempotente; no borra
reservas pendientes ni modifica configuración tras reinicio.
Render Free duerme tras 15 min y PostgreSQL Free expira a los 30 días.
Despertar primero con /health/ready hasta 200. Twilio/IA tienen sus propios
costos; no garantiza gratuidad. No usar datos personales ni clientes reales.
Fuentes: [Render Free](https://render.com/docs/free), [Web Services](https://render.com/docs/web-services),
[variables](https://render.com/docs/environment-variables).
