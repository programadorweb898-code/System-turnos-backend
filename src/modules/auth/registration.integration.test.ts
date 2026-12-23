import { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Server } from "node:http";
import bcrypt from "bcryptjs";
import { env } from "../../config/env.js";
import { AppDataSource } from "../../database/data-source.js";
import { createApp } from "../../app.js";

describe("POST /api/v1/auth/register (PostgreSQL)", () => {
  const prefix = `registro-prueba-${randomUUID().slice(0, 8)}`;
  const password = "registro-prueba-seguro";
  const originalJwtSecret = env.jwtSecret;
  let server: Server;
  let baseUrl: string;

  const body = (suffix: string) => ({
    businessName: "Negocio de prueba",
    slug: `${prefix}-${suffix}`,
    timezone: "America/Argentina/Buenos_Aires",
    email: `${prefix}-${suffix}@example.com`,
    password
  });

  const post = (path: string, payload: unknown) =>
    fetch(`${baseUrl}/api/v1/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });

  beforeAll(async () => {
    // Igual que las otras suites de repositorio, usar exclusivamente
    // DATABASE_URL de una base aislada de pruebas y migrada.
    // Las migraciones ya se aplican antes de Jest; no reimportar módulos
    // ESM de dist desde distintos entornos de prueba.
    AppDataSource.setOptions({ migrations: [] });
    // Fixture local de esta suite; CI no necesita configurar un secreto.
    env.jwtSecret = "secreto-exclusivo-pruebas-registro-no-produccion";
    await AppDataSource.initialize();
    server = createApp().listen(0);
    await new Promise<void>(resolve => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    env.jwtSecret = originalJwtSecret;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    if (AppDataSource.isInitialized) {
      await AppDataSource.query("DELETE FROM users WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE $1)", [prefix + "-%"]);
      await AppDataSource.query("DELETE FROM tenants WHERE slug LIKE $1", [prefix + "-%"]);
      await AppDataSource.destroy();
    }
  });

  it("registra dos negocios separados; los usuarios pueden ingresar y solo consultar su tenant", async () => {
    const credentialsA = body("a");
    const credentialsB = body("b");
    const registeredA = await post("auth/register", credentialsA);
    const registeredB = await post("auth/register", credentialsB);
    expect(registeredA.status).toBe(201);
    expect(registeredB.status).toBe(201);
    const a = await registeredA.json();
    const b = await registeredB.json();
    expect(a.business.status).toBe("draft");
    expect(a.user.tenantId).toBe(a.business.id);
    expect(b.user.tenantId).toBe(b.business.id);
    expect(a.business.id).not.toBe(b.business.id);
    expect(JSON.stringify(a)).not.toContain("password");

    for (const [credentials, registered] of [[credentialsA, a], [credentialsB, b]] as const) {
      const login = await post("auth/login", { email: credentials.email, password });
      expect(login.status).toBe(200);
      const result = await login.json();
      const tenant = await fetch(`${baseUrl}/api/v1/admin/tenant`, {
        headers: { authorization: `Bearer ${result.accessToken}` }
      });
      expect(tenant.status).toBe(200);
      expect(JSON.stringify(await tenant.json())).toContain(registered.business.id);
      const rows = await AppDataSource.query("SELECT password_hash FROM users WHERE id = $1", [registered.user.id]);
      expect(rows).toHaveLength(1);
      expect(rows[0].password_hash).not.toBe(password);
      await expect(bcrypt.compare(password, rows[0].password_hash)).resolves.toBe(true);
    }
  }, 15000);

  it("dos altas simultáneas con el mismo email dejan una única cuenta y ningún negocio huérfano", async () => {
    const first = body("race-a");
    const other = { ...body("race-b"), email: first.email.toUpperCase() };
    const responses = await Promise.all([post("auth/register", first), post("auth/register", other)]);
    expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
    const conflict = responses.find(r => r.status === 409)!;
    expect(await conflict.json()).toMatchObject({ error: { code: "REGISTRATION_CONFLICT" } });
    const rows = await AppDataSource.query(
      "SELECT t.slug, u.email FROM tenants t LEFT JOIN users u ON u.tenant_id = t.id WHERE t.slug IN ($1, $2)",
      [first.slug, other.slug]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe(first.email);
  }, 15000);

  it("rechaza slug repetido y no crea una cuenta para ese intento", async () => {
    const duplicate = { ...body("duplicado"), slug: body("a").slug };
    const response = await post("auth/register", duplicate);
    expect(response.status).toBe(409);
    expect(await AppDataSource.query("SELECT id FROM users WHERE email = $1", [duplicate.email])).toHaveLength(0);
  });

  it("limita los intentos por IP sin compartir el contador con login", async () => {
    const response = await post("auth/register", body("limited"));
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: "RATE_LIMIT_EXCEEDED" } });
    const login = await post("auth/login", { email: body("a").email, password });
    expect(login.status).toBe(200);
  });
});
