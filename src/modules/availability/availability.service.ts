import { getBusinessHourStarts, getLocalDayRange, isWithinBusinessHours } from "../appointments/appointment.time.js";
import { AvailabilityRepository } from "./availability.repository.js";
import { AvailabilityQuery, AvailabilitySlot } from "./availability.types.js";

export class AvailabilityUnavailableError extends Error {}

export class AvailabilityService {
  constructor(private readonly repository = new AvailabilityRepository()) {}

  async getAvailability(input: AvailabilityQuery): Promise<AvailabilitySlot[]> {
    const date = this.parseDate(input.date);
    const timezone = await this.repository.getTenantTimezone(input.tenantId);

    if (!timezone) throw new AvailabilityUnavailableError("El negocio no está disponible.");

    const range = getLocalDayRange(date, timezone);
    if (range.start >= range.end) return [];
    const context = await this.repository.getContext(
      input.tenantId, input.serviceId, input.professionalId, range.start, range.end
    );

    if (!context || context.tenant.status !== "published") {
      throw new AvailabilityUnavailableError("El negocio o el servicio no está disponible.");
    }

    if (context.dailyAppointments >= context.tenant.maxDailyAppointments) return [];
    if (context.professionals.length === 0) return [];

    const now = Date.now();
    const minimumNoticeMs = context.tenant.minimumBookingNoticeHours * 60 * 60_000;
    const slots: AvailabilitySlot[] = [];

    const interval = context.tenant.appointmentIntervalMinutes;
    // Si la zona cambia entre las dos lecturas, no mezclar reservas de otro
    // día civil con horarios nuevos. El cliente puede volver a consultar.
    if (context.tenant.timezone !== timezone) {
      throw new AvailabilityUnavailableError("La zona horaria cambió. Volvé a consultar.");
    }

    for (const startAt of getBusinessHourStarts(date, context.businessHours, timezone, interval)) {
      const endAt = new Date(startAt.getTime() + context.service.duration * 60_000);
      if (startAt.getTime() < now + minimumNoticeMs ||
          !isWithinBusinessHours(startAt, endAt, context.businessHours, timezone, interval)) continue;

      const availableProfessionals = context.professionals.filter(
        (professional) =>
          !context.appointments.some(
            (appointment) =>
              appointment.professionalId === professional.id &&
              appointment.startAt.getTime() < endAt.getTime() &&
              appointment.endAt.getTime() > startAt.getTime()
          ) &&
          !context.blockedTimes.some(
            (blockedTime) =>
              (blockedTime.professionalId === null || blockedTime.professionalId === professional.id) &&
              blockedTime.startsAt.getTime() < endAt.getTime() &&
              blockedTime.endsAt.getTime() > startAt.getTime()
          )
      );

      if (availableProfessionals.length === 0) continue;

      slots.push({
        startAt,
        endAt,
        professionals: availableProfessionals.map((professional) => ({
          id: professional.id,
          name: professional.name
        }))
      });
    }

    return slots;
  }

  private parseDate(value: string) {
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));

    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      throw new AvailabilityUnavailableError("La fecha no es válida.");
    }

    return date;
  }
}
