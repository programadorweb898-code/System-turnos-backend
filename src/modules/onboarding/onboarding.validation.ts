import { z } from "zod";
import { updateTenantFieldsSchema } from "../tenant/tenant.validation.js";

const text = (max: number) => z.string().trim().min(1).max(max);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const name = text(120);
const boundedInt = (max: number) => z.number().int().min(0).max(max);

export const onboardingDraftSchema = z.strictObject({
  name: updateTenantFieldsSchema.shape.name.optional(),
  rubro: text(120).optional(),
  timezone: updateTenantFieldsSchema.shape.timezone.optional(),
  services: z.array(z.strictObject({
    name, duration: z.number().int().min(1).max(1440),
    description: text(500).optional(),
    price: text(80).optional()
  })).max(30).optional(),
  professionals: z.array(z.strictObject({
    name,
    serviceNames: z.array(name).max(30)
  })).max(30).optional(),
  businessHours: z.array(z.strictObject({
    dayOfWeek: z.number().int().min(0).max(6), startTime: hhmm, endTime: hhmm
  })).max(35).optional(),
  blockedTimes: z.array(z.strictObject({
    startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }),
    reason: text(300).optional(),
    professionalName: name.optional()
  })).max(30).optional(),
  maxDailyAppointments: boundedInt(2147483647).optional(),
  minimumBookingNoticeHours: boundedInt(2147483647).optional(),
  appointmentIntervalMinutes: updateTenantFieldsSchema.shape.appointmentIntervalMinutes.optional(),
  cancellationPolicy: text(500).optional(),
  customerFields: z.array(z.enum(["name", "phone", "notes"])).max(3).optional()
});

export type OnboardingDraft = z.infer<typeof onboardingDraftSchema>;

export const chatRequestSchema = z.strictObject({
  message: text(2000),
  conversationId: z.string().uuid().optional()
});
export const confirmRequestSchema = z.strictObject({
  conversationId: z.string().uuid(),
  draftVersion: z.number().int().min(1).max(2147483647),
  idempotencyKey: text(120)
});
export const providerOutputSchema = z.strictObject({
  assistantMessage: text(2000),
  draft: onboardingDraftSchema
});

const key = (value: string) => value.trim().toLocaleLowerCase("es");

export function inspectDraft(draft: OnboardingDraft) {
  const missingFields: string[] = [];
  const validationErrors: string[] = [];
  const required = [
    "name", "rubro", "timezone", "services", "professionals", "businessHours",
    "maxDailyAppointments", "minimumBookingNoticeHours", "appointmentIntervalMinutes"
  ] as const;
  for (const field of required) {
    const value = draft[field];
    if (value === undefined || (Array.isArray(value) && value.length === 0)) missingFields.push(field);
  }
  const serviceNames = new Set<string>();
  for (const service of draft.services ?? []) {
    const id = key(service.name);
    if (serviceNames.has(id)) validationErrors.push("Hay servicios con nombres duplicados.");
    serviceNames.add(id);
  }
  const professionalNames = new Set<string>();
  const assigned = new Set<string>();
  for (const professional of draft.professionals ?? []) {
    const id = key(professional.name);
    if (professionalNames.has(id)) validationErrors.push("Hay profesionales con nombres duplicados.");
    professionalNames.add(id);
    const references = professional.serviceNames.map(key);
    if (!references.length || new Set(references).size !== references.length) {
      validationErrors.push("Cada profesional necesita servicios asignados sin duplicados.");
    }
    for (const ref of references) {
      if (!serviceNames.has(ref)) validationErrors.push("Una asignación referencia un servicio inexistente.");
      assigned.add(ref);
    }
  }
  if (draft.services?.length && draft.professionals?.length &&
    [...serviceNames].some(service => !assigned.has(service))) {
    validationErrors.push("Cada servicio necesita al menos un profesional asignado.");
  }
  const hours = draft.businessHours ?? [];
  for (let i = 0; i < hours.length; i++) {
    const h = hours[i];
    if (h.startTime >= h.endTime) validationErrors.push("Un horario no termina después de empezar.");
    for (let j = 0; j < i; j++) {
      const prev = hours[j];
      if (h.dayOfWeek === prev.dayOfWeek && h.startTime < prev.endTime && h.endTime > prev.startTime) {
        validationErrors.push("Los horarios de atención del mismo día se superponen.");
      }
    }
  }
  if (hours.length && draft.services?.length) {
    const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const longestOpening = Math.max(...hours.map(h => minutes(h.endTime) - minutes(h.startTime)));
    if (draft.services.some(s => s.duration > longestOpening)) {
      validationErrors.push("Hay servicios que no caben en ninguna franja de atención.");
    }
  }
  for (const block of draft.blockedTimes ?? []) {
    if (new Date(block.startsAt).getTime() >= new Date(block.endsAt).getTime()) {
      validationErrors.push("Un bloqueo no termina después de empezar.");
    }
    if (block.professionalName && !professionalNames.has(key(block.professionalName))) {
      validationErrors.push("Un bloqueo referencia un profesional inexistente.");
    }
  }
  if (draft.customerFields && (
    new Set(draft.customerFields).size !== draft.customerFields.length ||
    !draft.customerFields.includes("name") || !draft.customerFields.includes("phone")
  )) validationErrors.push("Los datos del cliente deben incluir nombre y teléfono, sin duplicados.");
  return { missingFields, validationErrors: [...new Set(validationErrors)] };
}
export const normalizeDraftName = key;
