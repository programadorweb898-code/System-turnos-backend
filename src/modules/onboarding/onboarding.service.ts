import { EntityManager } from "typeorm";
import { randomUUID } from "node:crypto";
import { AppDataSource } from "../../database/data-source.js";
import { Tenant } from "../../database/entities/tenant.entity.js";
import { Service } from "../../database/entities/service.entity.js";
import { Employee } from "../../database/entities/employee.entity.js";
import { BusinessHour } from "../../database/entities/business-hour.entity.js";
import { BlockedTime } from "../../database/entities/blocked-time.entity.js";
import { ProfessionalService } from "../../database/entities/professional-service.entity.js";
import { AuthenticatedUser } from "../auth/auth.types.js";
import { ChatMessage, OnboardingModelProvider, OnboardingProviderUnavailableError, createOnboardingProvider } from "./onboarding.provider.js";
import {
  OnboardingDraft, chatRequestSchema, confirmRequestSchema, inspectDraft,
  normalizeDraftName, onboardingDraftSchema, providerOutputSchema
} from "./onboarding.validation.js";

export class OnboardingError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) {
    super(message);
  }
}
type ConfirmResponse = {
  applied: true; conversationId: string; draftVersion: number; tenantId: string;
  status: "draft"; activationRequirements: string[];
};
interface Conversation {
  id: string;
  version: number;
  tenant_snapshot: string;
  draft: OnboardingDraft;
  history: ChatMessage[];
  applied_key: string | null;
  applied_response: ConfirmResponse | null;
}

const invalid = () => new OnboardingError(400, "INVALID_REQUEST", "La solicitud no es válida.");
const notFound = () => new OnboardingError(404, "NOT_FOUND", "La conversación no existe.");
const conflict = (message = "El borrador cambió. Revisá la última propuesta.") =>
  new OnboardingError(409, "ONBOARDING_CONFLICT", message);
const tenantSnapshot = (t: Tenant) => JSON.stringify({
  name: t.name, slug: t.slug, timezone: t.timezone, status: t.status,
  maxDailyAppointments: t.maxDailyAppointments,
  minimumBookingNoticeHours: t.minimumBookingNoticeHours,
  appointmentIntervalMinutes: t.appointmentIntervalMinutes,
  updatedAt: t.updatedAt.toISOString()
});
const historyLimit = 12;

async function findConversation(manager: EntityManager, actor: AuthenticatedUser, id?: string, lock = false): Promise<Conversation | undefined> {
  const rows: Conversation[] = await manager.query(
    `SELECT id, version, tenant_snapshot, draft, history, applied_key, applied_response
     FROM onboarding_conversations WHERE tenant_id = $1 AND user_id = $2
     AND ($3::uuid IS NULL OR id = $3::uuid) ${lock ? "FOR UPDATE" : ""}`,
    [actor.tenantId, actor.id, id ?? null]
  );
  return rows[0];
}

async function assertCurrentAdmin(manager: EntityManager, actor: AuthenticatedUser, lock = false) {
  if (actor.role !== "ADMIN") throw new OnboardingError(403, "FORBIDDEN", "Rol no autorizado.");
  const rows = await manager.query(
    `SELECT id FROM users WHERE id = $1 AND tenant_id = $2 AND role = 'ADMIN' AND status = 'ACTIVE'
    ${lock ? "FOR SHARE" : ""}`, [actor.id, actor.tenantId]
  );
  if (!rows.length) throw new OnboardingError(403, "FORBIDDEN", "Rol no autorizado.");
}

async function loadTenant(manager: EntityManager, actor: AuthenticatedUser, lock = false): Promise<Tenant> {
  if (lock) {
    // Mismo orden que los cambios de grilla/reserva/bloqueos, más bloqueo de
    // fila que impide nuevas referencias FK mientras se confirma el alta.
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      ["booking-and-blocked-time:" + actor.tenantId]);
  }
  const tenant = await manager.getRepository(Tenant).findOne({
    where: { id: actor.tenantId },
    ...(lock ? { lock: { mode: "pessimistic_write" as const } } : {})
  });
  if (!tenant) throw notFound();
  await assertCurrentAdmin(manager, actor, lock);
  return tenant;
}

async function ensureInitialSetup(manager: EntityManager, tenant: Tenant) {
  // El configurador inicial nunca borra ni modifica recursos existentes.
  if (tenant.status !== "draft" || tenant.onboardingProfile !== null) {
    throw conflict("El negocio ya tiene configuración o no está en borrador. Editalo desde el panel.");
  }
  const [{ existing }] = await manager.query(
    `SELECT (EXISTS(SELECT 1 FROM services WHERE tenant_id=$1)
      OR EXISTS(SELECT 1 FROM employees WHERE tenant_id=$1)
      OR EXISTS(SELECT 1 FROM business_hours WHERE tenant_id=$1)
      OR EXISTS(SELECT 1 FROM blocked_times WHERE tenant_id=$1)
      OR EXISTS(SELECT 1 FROM professional_services WHERE tenant_id=$1)
      OR EXISTS(SELECT 1 FROM appointments WHERE tenant_id=$1)
      OR EXISTS(SELECT 1 FROM website_integrations WHERE tenant_id=$1)) AS existing`,
    [tenant.id]
  );
  if (existing) throw conflict("El negocio ya tiene datos de agenda. Usá el panel para modificarlos.");
}

export class OnboardingService {
  constructor(private readonly provider: OnboardingModelProvider = createOnboardingProvider()) {}

  async getDraft(actor: AuthenticatedUser) {
    // Mantener una vista coherente del negocio y conversación incluso si otra
    // solicitud confirma/modifica en paralelo. Esta transacción sólo lee.
    return AppDataSource.transaction("REPEATABLE READ", async tx => {
      const tenant = await loadTenant(tx, actor);
      const current = await findConversation(tx, actor);
      if (!current) return { conversation: null };
      const draft = onboardingDraftSchema.parse(current.draft);
      const applied = current.applied_response !== null;
      let stale = !applied && tenantSnapshot(tenant) !== current.tenant_snapshot;
      // Un cambio manual de recursos puede no cambiar el timestamp del
      // negocio. La propuesta quedaría igualmente bloqueada al confirmar.
      if (!applied && !stale) {
        try {
          await ensureInitialSetup(tx, tenant);
        } catch (error) {
          if (!(error instanceof OnboardingError) || error.code !== "ONBOARDING_CONFLICT") throw error;
          stale = true;
        }
      }
      return {
        conversation: {
          conversationId: current.id,
          draftVersion: current.version,
          draft,
          ...inspectDraft(draft),
          history: current.history.slice(-historyLimit).map(({ role, content }) => ({ role, content })),
          applied,
          stale,
          ...(current.applied_response ? {
            activationRequirements: current.applied_response.activationRequirements
          } : {})
        }
      };
    });
  }

  async chat(actor: AuthenticatedUser, raw: unknown) {
    const parsed = chatRequestSchema.safeParse(raw);
    if (!parsed.success) throw invalid();
    const { message, conversationId } = parsed.data;
    const manager = AppDataSource.manager;
    const tenant = await loadTenant(manager, actor);
    const previous = await findConversation(manager, actor, conversationId);
    if (conversationId && !previous) throw notFound();
    if (previous?.applied_response) throw conflict("Esta propuesta ya fue aplicada.");
    await ensureInitialSetup(manager, tenant);
    const baseline = previous?.tenant_snapshot ?? tenantSnapshot(tenant);
    if (baseline !== tenantSnapshot(tenant)) throw conflict("Los datos del negocio cambiaron. Revisalos desde el panel.");
    const previousDraft = onboardingDraftSchema.parse(previous?.draft ?? { name: tenant.name, timezone: tenant.timezone });
    // La llamada externa no mantiene abierta una transacción ni recibe
    // identificadores del tenant/usuario, credenciales o datos de clientes.
    let generated: unknown;
    try {
      generated = await this.provider.generate({ draft: previousDraft, history: previous?.history ?? [], message });
    } catch { throw new OnboardingProviderUnavailableError(); }
    const output = providerOutputSchema.safeParse(generated);
    if (!output.success) throw new OnboardingProviderUnavailableError();
    const draft = output.data.draft;
    const { missingFields, validationErrors } = inspectDraft(draft);
    const ready = missingFields.length === 0 && validationErrors.length === 0;
    const assistantMessage = "Propuesta sin guardar. " + output.data.assistantMessage +
      (ready ? " Si estás de acuerdo, confirmá esta versión; si no, decime qué cambiar." : " Revisá los campos pendientes y los errores de validación.");
    const history: ChatMessage[] = [
      ...(previous?.history ?? []),
      { role: "user", content: message },
      { role: "assistant", content: assistantMessage }
    ];
    return AppDataSource.transaction(async tx => {
      const lockedTenant = await loadTenant(tx, actor, true);
      await ensureInitialSetup(tx, lockedTenant);
      if (tenantSnapshot(lockedTenant) !== baseline) throw conflict("Los datos del negocio cambiaron.");
      const current = await findConversation(tx, actor, undefined, true);
      if (current?.id !== previous?.id || current?.version !== previous?.version || current?.applied_response) {
        throw conflict();
      }
      const id = previous?.id ?? randomUUID();
      const version = (previous?.version ?? 0) + 1;
      if (previous) {
        await tx.query(
          `UPDATE onboarding_conversations SET version=$2, draft=$3::jsonb, history=$4::jsonb,
          updated_at=now() WHERE id=$1 AND tenant_id=$5 AND user_id=$6`,
          [id, version, JSON.stringify(draft), JSON.stringify(history.slice(-historyLimit)), actor.tenantId, actor.id]
        );
      } else {
        await tx.query(
          `INSERT INTO onboarding_conversations(id,tenant_id,user_id,version,tenant_snapshot,draft,history)
          VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)`,
          [id,actor.tenantId,actor.id,version,baseline,JSON.stringify(draft),JSON.stringify(history.slice(-historyLimit))]
        );
      }
      return { assistantMessage, conversationId: id, draftVersion: version, draft, missingFields, validationErrors };
    });
  }

  async confirm(actor: AuthenticatedUser, raw: unknown): Promise<ConfirmResponse> {
    const parsed = confirmRequestSchema.safeParse(raw);
    if (!parsed.success) throw invalid();
    const { conversationId, draftVersion, idempotencyKey } = parsed.data;
    return AppDataSource.transaction(async tx => {
      const tenant = await loadTenant(tx, actor, true);
      const current = await findConversation(tx, actor, conversationId, true);
      if (!current) throw notFound();
      if (current.version !== draftVersion) throw conflict();
      if (current.applied_response) {
        if (current.applied_key !== idempotencyKey) throw conflict("Esta propuesta ya fue aplicada.");
        return current.applied_response;
      }
      await ensureInitialSetup(tx, tenant);
      if (tenantSnapshot(tenant) !== current.tenant_snapshot) throw conflict("Los datos del negocio cambiaron.");
      const draft = onboardingDraftSchema.safeParse(current.draft);
      if (!draft.success) throw invalid();
      const { missingFields, validationErrors } = inspectDraft(draft.data);
      if (missingFields.length || validationErrors.length) {
        throw new OnboardingError(400, "INCOMPLETE_DRAFT", "La propuesta todavía tiene campos faltantes o inválidos.");
      }
      await this.apply(tx, tenant, draft.data);
      const response: ConfirmResponse = {
        applied: true, conversationId, draftVersion, tenantId: tenant.id, status: "draft",
        activationRequirements: [
          "Verificar el correo del propietario antes de activar el canal.",
          "Vincular y verificar WhatsApp.",
          "Publicar explícitamente el negocio."
        ]
      };
      await tx.query(
        `UPDATE onboarding_conversations SET applied_key=$4, applied_response=$5::jsonb,
         updated_at=now() WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
        [conversationId, actor.tenantId, actor.id, idempotencyKey, JSON.stringify(response)]
      );
      return response;
    });
  }

  private async apply(tx: EntityManager, tenant: Tenant, draft: OnboardingDraft) {
    // inspectDraft exige los campos y comprueba las referencias antes de entrar aquí.
    const tenantId = tenant.id;
    const services = new Map<string, string>();
    const professionals = new Map<string, string>();
    const servicePrices: {serviceId: string; price: string}[] = [];
    for (const s of draft.services!) {
      const repo = tx.getRepository(Service);
      const saved = await repo.save(repo.create({ tenantId, name: s.name, duration: s.duration, description: s.description ?? null }));
      services.set(normalizeDraftName(s.name), saved.id);
      if (s.price !== undefined) servicePrices.push({ serviceId: saved.id, price: s.price });
    }
    for (const p of draft.professionals!) {
      const repo = tx.getRepository(Employee);
      const saved = await repo.save(repo.create({ tenantId, name: p.name }));
      professionals.set(normalizeDraftName(p.name), saved.id);
      const assignments = tx.getRepository(ProfessionalService);
      await assignments.save(p.serviceNames.map(s => assignments.create({
        tenantId, professionalId: saved.id, serviceId: services.get(normalizeDraftName(s))!
      })));
    }
    const hourRepo = tx.getRepository(BusinessHour);
    await hourRepo.save(draft.businessHours!.map(h => hourRepo.create({ tenantId, ...h })));
    const blockRepo = tx.getRepository(BlockedTime);
    if (draft.blockedTimes?.length) await blockRepo.save(draft.blockedTimes.map(b => blockRepo.create({
      tenantId, startsAt: new Date(b.startsAt), endsAt: new Date(b.endsAt), reason: b.reason ?? null,
      professionalId: b.professionalName ? professionals.get(normalizeDraftName(b.professionalName))! : null
    })));
    // Los metadatos son informativos; no confundirlos con políticas ya aplicadas por el Booking Engine.
    Object.assign(tenant, {
      name: draft.name!, timezone: draft.timezone!, maxDailyAppointments: draft.maxDailyAppointments!,
      minimumBookingNoticeHours: draft.minimumBookingNoticeHours!, appointmentIntervalMinutes: draft.appointmentIntervalMinutes!,
      onboardingProfile: {
        rubro: draft.rubro!,
        cancellationPolicy: draft.cancellationPolicy ?? null,
        customerFields: draft.customerFields ?? ["name", "phone"],
        servicePrices
      }
    });
    await tx.getRepository(Tenant).save(tenant);
  }
}
