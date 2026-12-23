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

- `GET /api/v1/admin/onboarding/draft`: retoma el borrador del administrador
  autenticado sin llamada a la IA ni cambios en la agenda o versión. Devuelve
  `{conversation:null}` si no existe, o
  `{conversation:{conversationId,draftVersion,draft,missingFields,validationErrors,history,applied,stale,activationRequirements?}}`.
  El historial contiene hasta 12 mensajes `{role,content}`. `stale` indica que
  cambios manuales posteriores impiden confirmar la propuesta. Una conversación
  aplicada permanece visible con `applied:true,stale:false` y los requisitos
  de activación. No se exponen claves de idempotencia ni IDs de usuario/tenant.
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
