import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppDataSource } from "../../database/data-source.js";
import {
  AdminEmailAlreadyExistsError,
  BootstrapConfigError,
  createBootstrapAdminService
} from "../../bootstrap/bootstrap-admin.service.js";
import {
  BootstrapAdminInput,
  BootstrapAdminResult
} from "../../bootstrap/bootstrap-admin.types.js";
import { TenantSlugAlreadyExistsError } from "../tenant/tenant.service.js";
import { updateTenantFieldsSchema } from "../tenant/tenant.validation.js";
import { userCredentialsFieldsSchema } from "./user.validation.js";

export const registrationRequestSchema = z.strictObject({
  businessName: updateTenantFieldsSchema.shape.name,
  timezone: updateTenantFieldsSchema.shape.timezone,
  slug: updateTenantFieldsSchema.shape.slug.optional(),
  ...userCredentialsFieldsSchema
});

export class InvalidRegistrationInputError extends Error {}
export class RegistrationConflictError extends Error {}

type ProvisionBusiness = (input: BootstrapAdminInput) => Promise<BootstrapAdminResult>;

function provisionBusiness(input: BootstrapAdminInput): Promise<BootstrapAdminResult> {
  return AppDataSource.transaction((manager) =>
    createBootstrapAdminService(manager).run(input)
  );
}

// El slug generado incluye un sufijo para no rechazar negocios que comparten
// nombre comercial. No incorpora datos personales del administrador.
function generateSlug(name: string): string {
  const base = name.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 67)
    .replace(/-+$/g, "");
  return `${base || "negocio"}-${randomUUID().slice(0, 12).replace("-", "")}`;
}

function isRegistrationUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const source = error as { driverError?: unknown };
  const detail = (source.driverError ?? error) as { code?: unknown; constraint?: unknown };
  return detail.code === "23505" &&
    (detail.constraint === "UQ_tenants_slug" || detail.constraint === "UQ_users_email");
}

export class RegistrationService {
  constructor(private readonly provision: ProvisionBusiness = provisionBusiness) {}

  async register(input: unknown) {
    const parsed = registrationRequestSchema.safeParse(input);
    if (!parsed.success) {
      throw new InvalidRegistrationInputError("Los datos de registro no son válidos.");
    }

    const { businessName, timezone, email, password, slug } = parsed.data;
    const businessSlug = slug ?? generateSlug(businessName);

    try {
      const created = await this.provision({
        businessName,
        businessSlug,
        timezone,
        adminEmail: email,
        adminPassword: password
      });

      // Respuesta allowlist: nunca serializar entidades que incluyan passwordHash.
      return {
        business: {
          id: created.tenantId,
          name: businessName,
          slug: created.tenantSlug,
          timezone,
          status: "draft" as const
        },
        user: {
          id: created.adminUserId,
          email: created.adminEmail,
          tenantId: created.tenantId,
          role: "ADMIN" as const
        }
      };
    } catch (error) {
      if (error instanceof BootstrapConfigError) {
        throw new InvalidRegistrationInputError("Los datos de registro no son válidos.");
      }
      // Los prechequeos mejoran UX, pero son las restricciones únicas y la
      // transacción las que evitan duplicados incluso bajo concurrencia.
      if (
        error instanceof TenantSlugAlreadyExistsError ||
        error instanceof AdminEmailAlreadyExistsError ||
        isRegistrationUniqueViolation(error)
      ) {
        throw new RegistrationConflictError("El email o identificador del negocio ya está en uso.");
      }
      // No reenviar QueryFailedError: puede incluir parámetros sensibles
      // (email, hash de contraseña) en el log global.
      throw new Error("No se pudo completar el registro del negocio.");
    }
  }
}
