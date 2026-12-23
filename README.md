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
