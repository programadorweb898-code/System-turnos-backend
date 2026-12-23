import { AddressInfo } from "node:net";
import { Server } from "node:http";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { env } from "../../config/env.js";
import { AppDataSource } from "../../database/data-source.js";
import { createApp } from "../../app.js";
import { JWT_AUDIENCE, JWT_ISSUER } from "../auth/auth.service.js";
import { User } from "../../database/entities/user.entity.js";
import { Tenant } from "../../database/entities/tenant.entity.js";
import { UserRepository } from "../auth/user.repository.js";
import { TenantRepository } from "../tenant/tenant.repository.js";
import { OnboardingDraft } from "./onboarding.validation.js";

const complete: OnboardingDraft = {
  name: "Barbería simulada", rubro: "Barbería", timezone: "America/Argentina/Buenos_Aires",
  services: [{ name: "Corte", duration: 30, price: "ARS 5000" }, { name: "Barba", duration: 15 }],
  professionals: [{ name: "Profesional", serviceNames: ["Corte", "Barba"] }],
  businessHours: [1,2,3,4,5,6].flatMap(dayOfWeek => [
    { dayOfWeek, startTime: "09:00", endTime: "13:00" },
    { dayOfWeek, startTime: "14:00", endTime: "17:00" }
  ]),
  blockedTimes: [{ startsAt: "2099-01-01T09:00:00-03:00", endsAt: "2099-01-01T10:00:00-03:00", professionalName: "Profesional" }],
  maxDailyAppointments: 12, minimumBookingNoticeHours: 1, appointmentIntervalMinutes: 15,
  cancellationPolicy: "Solicitar con anticipación", customerFields: ["name", "phone"]
};
const secret = "secreto-de-prueba-onboarding-solo-ci";

describe("Configurador de agenda HTTP / PostgreSQL", () => {
  const oldSecret = env.jwtSecret;
  const tenants: string[] = [];
  const users: string[] = [];
  const generate = jest.fn();
  let server: Server;
  let base: string;
  let trigger: string | undefined;

  const token = (id: string) => jwt.sign({ sub: id }, secret, { algorithm: "HS256", issuer: JWT_ISSUER, audience: JWT_AUDIENCE });
  async function createOwner(tenantId?: string) {
    const suffix = randomUUID();
    return AppDataSource.transaction(async tx => {
      const tenant = tenantId ? { id: tenantId } : await new TenantRepository(tx).create("Negocio inicial", "onboard-" + suffix, "UTC");
      if (!tenantId) tenants.push(tenant.id);
      const user = await new UserRepository(tx.getRepository(User)).create(
        "onboard-" + suffix + "@example.com", "test-clave-ficticia", tenant.id
      );
      users.push(user.id);
      return { tenantId: tenant.id, token: token(user.id), id: user.id };
    });
  }
  async function post(path: string, auth: string | undefined, body: unknown) {
    const res = await fetch(base + "/api/v1/admin/onboarding/" + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { authorization: "Bearer " + auth } : {}) },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  }
  async function getDraft(auth?: string, query = "") {
    const res = await fetch(base + "/api/v1/admin/onboarding/draft" + query, {
      headers: auth ? { authorization: "Bearer " + auth } : {}
    });
    return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
  }
  async function count(table: "services" | "employees" | "business_hours" | "professional_services" | "blocked_times", tenantId: string) {
    const [{ n }] = await AppDataSource.query("SELECT COUNT(*)::int AS n FROM " + table + " WHERE tenant_id=$1", [tenantId]);
    return n as number;
  }
  function propose(draft: OnboardingDraft = complete) {
    generate.mockResolvedValue({ assistantMessage: "Revisá estos datos.", draft });
  }
  const confirmBody = (preview: any, key: string = randomUUID()) => ({
    conversationId: preview.conversationId, draftVersion: preview.draftVersion, idempotencyKey: key
  });

  beforeAll(async () => {
    env.jwtSecret = secret;
    AppDataSource.setOptions({ migrations: [] });
    await AppDataSource.initialize();
    server = createApp({ onboardingProvider: { generate } }).listen(0);
    await new Promise<void>(resolve => server.once("listening", resolve));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    env.jwtSecret = oldSecret;
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    if (AppDataSource.isInitialized) {
      if (trigger) {
        await AppDataSource.query("DROP TRIGGER IF EXISTS " + trigger + " ON business_hours");
        await AppDataSource.query("DROP FUNCTION IF EXISTS " + trigger + "()");
      }
      for (const table of ["onboarding_conversations", "blocked_times", "professional_services",
        "business_hours", "services", "employees", "users"]) {
        await AppDataSource.query("DELETE FROM " + table + " WHERE tenant_id = ANY($1::uuid[])", [tenants]);
      }
      await AppDataSource.query("DELETE FROM tenants WHERE id = ANY($1::uuid[])", [tenants]);
      await AppDataSource.destroy();
    }
  });

  it("recupera solamente el borrador propio sin modelo, sin avanzar versión ni escribir agenda", async () => {
    const a = await createOwner();
    const b = await createOwner();
    const sameTenant = await createOwner(a.tenantId);
    const unauthenticated = await getDraft();
    expect(unauthenticated.status).toBe(401);
    expect(await getDraft(a.token)).toEqual({ status:200,body:{conversation:null},cache:"no-store" });

    propose({name:"Negocio incompleto"});
    const preview = await post("chat", a.token, {message:"Primera propuesta"});
    expect(preview.status).toBe(200);
    const calls = generate.mock.calls.length;
    const one = await getDraft(a.token);
    const twice = await getDraft(a.token);
    expect(one).toEqual(twice);
    expect(one).toMatchObject({
      status:200, cache:"no-store", body:{conversation:{
        conversationId:preview.body.conversationId,
        draftVersion:1,
        draft:preview.body.draft,
        missingFields:preview.body.missingFields,
        validationErrors:preview.body.validationErrors,
        history:[{role:"user",content:"Primera propuesta"},{role:"assistant",content:preview.body.assistantMessage}],
        applied:false, stale:false
      }}
    });
    expect(Object.keys(one.body.conversation).sort()).toEqual([
      "conversationId","draftVersion","draft","missingFields","validationErrors","history","applied","stale"
    ].sort());
    expect(generate.mock.calls).toHaveLength(calls);
    expect(await count("services", a.tenantId)).toBe(0);
    for (const other of [b, sameTenant]) {
      expect((await getDraft(other.token, "?conversationId=" + preview.body.conversationId)).body).toEqual({conversation:null});
    }
    await AppDataSource.query("UPDATE users SET status='DISABLED' WHERE id=$1", [a.id]);
    expect((await getDraft(a.token)).status).toBe(403);
  }, 15000);

  it("requiere autenticación, preserva borrador, valida, aísla usuarios y aplica versión aprobada", async () => {
    const a = await createOwner();
    const b = await createOwner();
    const sameTenant = await createOwner(a.tenantId);
    propose({ name: "Barbería simulada" });
    expect((await post("chat", undefined, { message: "Hola" })).status).toBe(401);
    expect((await post("chat", a.token, { message: "Hola", tenantId: b.tenantId })).status).toBe(400);
    const first = await post("chat", a.token, { message: "Tengo una barbería" });
    expect(first.status).toBe(200);
    expect(first.body.draftVersion).toBe(1);
    expect(first.body.missingFields).toContain("services");
    expect((await post("confirm", a.token, confirmBody(first.body))).body.error.code).toBe("INCOMPLETE_DRAFT");
    expect((await post("chat", b.token, { message: "Intento", conversationId: first.body.conversationId })).status).toBe(404);
    expect((await post("confirm", sameTenant.token, confirmBody(first.body))).status).toBe(404);
    expect(await count("services", a.tenantId)).toBe(0);
    expect(await count("services", b.tenantId)).toBe(0);

    propose();
    const second = await post("chat", a.token, { message: "Trabajo con estos horarios", conversationId: first.body.conversationId });
    expect(second.body.missingFields).toEqual([]);
    expect(second.body.validationErrors).toEqual([]);
    expect(second.body.draftVersion).toBe(2);
    const third = await post("chat", a.token, { message: "Confirmo", conversationId: first.body.conversationId });
    expect(third.body.draftVersion).toBe(3);
    expect(third.body.assistantMessage).toContain("Propuesta sin guardar");
    expect(await count("services", a.tenantId)).toBe(0);
    expect((await post("confirm", a.token, confirmBody(second.body))).status).toBe(409);

    const body = confirmBody(third.body);
    const approved = await post("confirm", a.token, body);
    expect(approved).toMatchObject({ status:200, body:{applied:true, status:"draft", draftVersion:3, tenantId:a.tenantId} });
    expect(await post("confirm", a.token, body)).toEqual(approved);
    expect((await post("confirm", a.token, confirmBody(third.body))).status).toBe(409);
    expect(await count("services", a.tenantId)).toBe(2);
    expect(await count("employees", a.tenantId)).toBe(1);
    expect(await count("professional_services", a.tenantId)).toBe(2);
    expect(await count("business_hours", a.tenantId)).toBe(12);
    expect(await count("blocked_times", a.tenantId)).toBe(1);
    const tenant = await AppDataSource.getRepository(Tenant).findOneByOrFail({ id:a.tenantId });
    expect(tenant).toMatchObject({ status:"draft", appointmentIntervalMinutes:15, maxDailyAppointments:12, onboardingProfile:{rubro:"Barbería"} });
    expect(await count("services", b.tenantId)).toBe(0);
    const calls = generate.mock.calls.length;
    const restored = await getDraft(a.token);
    expect(restored.status).toBe(200);
    expect(restored.body.conversation).toMatchObject({
      applied:true,stale:false,draftVersion:3,conversationId:third.body.conversationId,
      activationRequirements:approved.body.activationRequirements
    });
    expect(restored.body.conversation).not.toHaveProperty("applied_key");
    expect(restored.body.conversation).not.toHaveProperty("tenantId");
    expect(generate.mock.calls).toHaveLength(calls);
    expect((await post("chat", a.token, { message: "Modificar", conversationId: third.body.conversationId })).status).toBe(409);
  }, 20000);

  it("rechaza output no ajustado al esquema sin guardar y propone errores referenciales", async () => {
    const a = await createOwner();
    generate.mockResolvedValue({ assistantMessage: "Hecho", draft: { ...complete, tenantId: "intruso" } });
    expect((await post("chat", a.token, { message:"Probá" })).status).toBe(503);
    const rows = await AppDataSource.query("SELECT id FROM onboarding_conversations WHERE tenant_id=$1", [a.tenantId]);
    expect(rows).toHaveLength(0);
    propose({ ...complete, professionals:[{name:"Uno",serviceNames:["No existe"]}], businessHours:[
      {dayOfWeek:1,startTime:"09:00",endTime:"13:00"}, {dayOfWeek:1,startTime:"12:00",endTime:"15:00"}
    ] });
    const preview = await post("chat", a.token, { message:"Datos inconsistentes" });
    expect(preview.status).toBe(200);
    expect(preview.body.validationErrors.length).toBeGreaterThan(0);
    expect((await post("confirm", a.token, confirmBody(preview.body))).status).toBe(400);
    expect(await count("services", a.tenantId)).toBe(0);
  });

  it("dos respuestas simultáneas no pisan versiones; confirmar dos veces con misma clave no duplica", async () => {
    const a = await createOwner();
    propose();
    const initial = await post("chat", a.token, { message:"Configurar" });
    const waiting: (() => void)[] = [];
    generate.mockImplementation(() => new Promise(resolve => {
      waiting.push(() => resolve({ assistantMessage:"Revisión", draft:complete }));
      if (waiting.length === 2) waiting.splice(0).forEach(f => f());
    }));
    const results = await Promise.all([
      post("chat", a.token, { message:"A", conversationId:initial.body.conversationId }),
      post("chat", a.token, { message:"B", conversationId:initial.body.conversationId })
    ]);
    expect(results.map(x => x.status).sort()).toEqual([200,409]);
    const latest = results.find(x => x.status === 200)!;
    const body = confirmBody(latest.body);
    const confirmed = await Promise.all([post("confirm", a.token, body), post("confirm", a.token, body)]);
    expect(confirmed[0].status).toBe(200);
    expect(confirmed[0]).toEqual(confirmed[1]);
    expect(await count("services", a.tenantId)).toBe(2);
  }, 15000);

  it("no sobreescribe recursos manuales ni cambios en reglas posteriores a la vista previa", async () => {
    const a = await createOwner();
    const b = await createOwner();
    propose();
    const pa = await post("chat", a.token, { message:"Configurar A" });
    const pb = await post("chat", b.token, { message:"Configurar B" });
    await AppDataSource.query("INSERT INTO services(tenant_id,name,duration) VALUES($1,'Manual',45)", [a.tenantId]);
    await AppDataSource.query("UPDATE tenants SET max_daily_appointments=5 WHERE id=$1", [b.tenantId]);
    const calls = generate.mock.calls.length;
    expect((await getDraft(a.token)).body.conversation).toMatchObject({applied:false,stale:true});
    expect((await getDraft(b.token)).body.conversation).toMatchObject({applied:false,stale:true});
    expect(generate.mock.calls).toHaveLength(calls);
    expect((await post("confirm", a.token, confirmBody(pa.body))).status).toBe(409);
    expect((await post("confirm", b.token, confirmBody(pb.body))).status).toBe(409);
    expect(await count("services", a.tenantId)).toBe(1);
    expect(await count("services", b.tenantId)).toBe(0);
    expect(await AppDataSource.getRepository(Tenant).findOneBy({ id:b.tenantId })).toMatchObject({ maxDailyAppointments:5 });
  });

  it("un fallo en mitad de la aplicación revierte todas las escrituras y permite reintento", async () => {
    const a = await createOwner();
    propose();
    const preview = await post("chat", a.token, { message:"Configurar" });
    trigger = "onboard_fail_" + randomUUID().replace(/-/g,"");
    await AppDataSource.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.tenant_id = '${a.tenantId}'::uuid THEN RAISE EXCEPTION 'fallo simulado de QA'; END IF;
      RETURN NEW; END; $$`);
    await AppDataSource.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON business_hours FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    const body = confirmBody(preview.body);
    const failed = await post("confirm", a.token, body);
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain("fallo simulado");
    expect(await count("services", a.tenantId)).toBe(0);
    expect(await count("employees", a.tenantId)).toBe(0);
    expect(await count("professional_services", a.tenantId)).toBe(0);
    await AppDataSource.query("DROP TRIGGER " + trigger + " ON business_hours");
    await AppDataSource.query("DROP FUNCTION " + trigger + "()");
    trigger = undefined;
    expect((await post("confirm", a.token, body)).status).toBe(200);
    expect(await count("services", a.tenantId)).toBe(2);
  }, 15000);
});
