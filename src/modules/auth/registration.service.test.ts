import { AdminEmailAlreadyExistsError } from "../../bootstrap/bootstrap-admin.service.js";
import { TenantSlugAlreadyExistsError } from "../tenant/tenant.service.js";
import {
  InvalidRegistrationInputError,
  RegistrationConflictError,
  RegistrationService
} from "./registration.service.js";

const payload = {
  businessName: "  Peluquería Paraná  ",
  timezone: "America/Argentina/Buenos_Aires",
  email: "  ADMIN@EXAMPLE.COM ",
  password: "una-clave-segura"
};

describe("RegistrationService", () => {
  function setup() {
    const provision = jest.fn(async (input) => ({
      tenantId: "tenant",
      tenantSlug: input.businessSlug,
      adminUserId: "user",
      adminEmail: input.adminEmail
    }));
    return { provision, service: new RegistrationService(provision) };
  }

  it("normaliza la entrada, propone un slug y devuelve únicamente datos seguros", async () => {
    const { provision, service } = setup();
    const result = await service.register(payload);
    expect(provision).toHaveBeenCalledWith({
      businessName: "Peluquería Paraná",
      businessSlug: expect.stringMatching(/^peluqueria-parana-[a-f0-9]+$/),
      timezone: payload.timezone,
      adminEmail: "admin@example.com",
      adminPassword: payload.password
    });
    expect(result).toEqual({
      business: { id: "tenant", name: "Peluquería Paraná", slug: expect.any(String), timezone: payload.timezone, status: "draft" },
      user: { id: "user", email: "admin@example.com", tenantId: "tenant", role: "ADMIN" }
    });
  });

  it("respeta el slug explícito", async () => {
    const { service } = setup();
    expect((await service.register({ ...payload, slug: "peluqueria" })).business.slug).toBe("peluqueria");
  });

  it("genera slugs distintos para negocios con el mismo nombre", async () => {
    const { service } = setup();
    expect((await service.register(payload)).business.slug)
      .not.toBe((await service.register(payload)).business.slug);
  });

  it.each([
    { businessName: " " },
    { businessName: "a".repeat(121) },
    { slug: "Mal Slug" },
    { timezone: "No/Existe" },
    { email: "bad-email" },
    { password: "corta" },
    { password: "á".repeat(37) },
    { tenantId: "victim-tenant" },
    { role: "ADMIN" },
    { status: "published" }
  ])("rechaza entrada inválida o campos no autorizados: %p", async (change) => {
    const { service, provision } = setup();
    await expect(service.register({ ...payload, ...change })).rejects.toBeInstanceOf(InvalidRegistrationInputError);
    expect(provision).not.toHaveBeenCalled();
  });

  it.each([
    new AdminEmailAlreadyExistsError(),
    new TenantSlugAlreadyExistsError(),
    { code: "23505", constraint: "UQ_users_email" },
    { driverError: { code: "23505", constraint: "UQ_tenants_slug" } }
  ])("traduce duplicados, incluso carreras de Postgres, a conflicto", async (error) => {
    const { service, provision } = setup();
    provision.mockRejectedValue(error);
    await expect(service.register(payload)).rejects.toBeInstanceOf(RegistrationConflictError);
  });

  it("no divulga parámetros sensibles de errores de base de datos", async () => {
    const { service, provision } = setup();
    provision.mockRejectedValue(new Error("query with secret credential"));
    await expect(service.register(payload)).rejects.toThrow(/^No se pudo completar el registro del negocio\.$/);
  });
});
