import { DataSource, EntityManager } from "typeorm";
import { AppDataSource } from "../../database/data-source.js";
import { Appointment } from "../../database/entities/appointment.entity.js";
import { BlockedTime } from "../../database/entities/blocked-time.entity.js";
import { BusinessHour } from "../../database/entities/business-hour.entity.js";
import { Employee } from "../../database/entities/employee.entity.js";
import { ProfessionalService } from "../../database/entities/professional-service.entity.js";
import { Service } from "../../database/entities/service.entity.js";
import { Tenant } from "../../database/entities/tenant.entity.js";

import { isWithinBusinessHours } from "./appointment.time.js";

export class AppointmentScheduleChangedError extends Error {}
export class AppointmentDailyLimitError extends Error {}
export class AppointmentProfessionalBlockedError extends Error {}
export class AppointmentTenantBlockedError extends Error {}

export interface AppointmentCreationContext {
  tenant: Tenant;
  service: Service;
  professionals: Employee[];
  businessHours: BusinessHour[];
  blocked: boolean;
  blockedProfessionalIds: string[];
  dailyAppointments: number;
}

export class AppointmentRepository {
  constructor(
    private readonly dataSource: DataSource = AppDataSource,
    // Permite que un adaptador de canal vincule identidad e idempotencia
    // dentro de la misma transacción que la reserva.
    private readonly manager: EntityManager = dataSource.manager
  ) {}

  async getCreationContext(tenantId: string, serviceId: string, startAt: Date): Promise<AppointmentCreationContext | null> {
    const tenantRepository = this.manager.getRepository(Tenant);
    const serviceRepository = this.manager.getRepository(Service);
    const businessHourRepository = this.manager.getRepository(BusinessHour);
    const blockedTimeRepository = this.manager.getRepository(BlockedTime);

    const tenant = await tenantRepository.findOne({ where: { id: tenantId } });
    if (!tenant) return null;

    const service = await serviceRepository.findOne({ where: { id: serviceId, tenantId, status: "active" } });
    if (!service) return null;

    const endAt = new Date(startAt.getTime() + service.duration * 60_000);

    const businessHours = await businessHourRepository.find({
      where: { tenantId },
      order: { dayOfWeek: "ASC", startTime: "ASC" }
    });

    const blocked = await blockedTimeRepository
      .createQueryBuilder("blocked")
      .where("blocked.tenant_id = :tenantId", { tenantId })
      .andWhere("blocked.professional_id IS NULL")
      .andWhere("blocked.starts_at < :endAt", { endAt })
      .andWhere("blocked.ends_at > :startAt", { startAt })
      .getExists();

    const dailyAppointments = await this.countAppointmentsForLocalDate(this.manager, tenantId, startAt, tenant.timezone);

    const assignments = await this.manager
      .getRepository(ProfessionalService)
      .createQueryBuilder("assignment")
      .innerJoinAndSelect(Employee, "professional", "professional.id = assignment.professional_id")
      .where("assignment.tenant_id = :tenantId", { tenantId })
      .andWhere("assignment.service_id = :serviceId", { serviceId })
      .andWhere("professional.tenant_id = :tenantId", { tenantId })
      .andWhere("professional.status = 'active'")
      .getRawMany<{ professional_id: string; professional_name: string }>();

    const professionals = assignments.map((row) => {
      const professional = new Employee();
      professional.id = row.professional_id;
      professional.tenantId = tenantId;
      professional.name = row.professional_name;
      professional.status = "active";
      return professional;
    });

    const professionalIds = professionals.map((professional) => professional.id);
    const blockedProfessionalIds = professionalIds.length
      ? await blockedTimeRepository
          .createQueryBuilder("blocked")
          .select("blocked.professional_id", "professional_id")
          .where("blocked.tenant_id = :tenantId", { tenantId })
          .andWhere("blocked.professional_id IN (:...professionalIds)", { professionalIds })
          .andWhere("blocked.starts_at < :endAt", { endAt })
          .andWhere("blocked.ends_at > :startAt", { startAt })
          .getRawMany<{ professional_id: string }>()
          .then((rows) => [...new Set(rows.map((row) => row.professional_id))])
      : [];

    return { tenant, service, professionals, businessHours, blocked, blockedProfessionalIds, dailyAppointments };
  }

  async create(input: {
    tenantId: string; customerName: string; customerPhone: string; customerNotes: string | null;
    serviceId: string; professionalId: string; startAt: Date; endAt: Date; timezone: string;
    maxDailyAppointments: number;
  }): Promise<Appointment> {
    return this.manager.transaction(async (manager) => {
      const repository = manager.getRepository(Appointment);

      // Serialize bookings and blocked-time creation for the same tenant.
      await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        "booking-and-blocked-time:" + input.tenantId
      ]);

      // Revalidar la grilla dentro del mismo lock que la actualización del
      // tenant: una propuesta confirmada con reglas antiguas debe rechazarse.
      const tenant = await manager.getRepository(Tenant).findOneBy({ id: input.tenantId });
      const businessHours = await manager.getRepository(BusinessHour).findBy({ tenantId: input.tenantId });
      if (!tenant || tenant.status !== "published" ||
          !isWithinBusinessHours(input.startAt, input.endAt, businessHours,
            tenant.timezone, tenant.appointmentIntervalMinutes) ||
          input.startAt.getTime() < Date.now() + tenant.minimumBookingNoticeHours * 3_600_000) {
        throw new AppointmentScheduleChangedError("El horario ya no coincide con las reglas actuales del negocio.");
      }

      await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        this.getDailyLimitLockKey(input.tenantId, input.startAt, tenant.timezone)
      ]);

      const dailyAppointments = await this.countAppointmentsForLocalDate(manager, input.tenantId, input.startAt, tenant.timezone);
      if (dailyAppointments >= tenant.maxDailyAppointments) {
        throw new AppointmentDailyLimitError("El negocio alcanzó el límite diario de turnos.");
      }

      const tenantBlocked = await manager
        .getRepository(BlockedTime)
        .createQueryBuilder("blocked")
        .where("blocked.tenant_id = :tenantId", { tenantId: input.tenantId })
        .andWhere("blocked.professional_id IS NULL")
        .andWhere("blocked.starts_at < :endAt", { endAt: input.endAt })
        .andWhere("blocked.ends_at > :startAt", { startAt: input.startAt })
        .getExists();

      if (tenantBlocked) {
        throw new AppointmentTenantBlockedError("El horario seleccionado está bloqueado.");
      }

      const professionalBlocked = await manager
        .getRepository(BlockedTime)
        .createQueryBuilder("blocked")
        .where("blocked.tenant_id = :tenantId", { tenantId: input.tenantId })
        .andWhere("blocked.professional_id = :professionalId", { professionalId: input.professionalId })
        .andWhere("blocked.starts_at < :endAt", { endAt: input.endAt })
        .andWhere("blocked.ends_at > :startAt", { startAt: input.startAt })
        .getExists();

      if (professionalBlocked) {
        throw new AppointmentProfessionalBlockedError("El profesional está bloqueado en el horario seleccionado.");
      }

      return repository.save(repository.create({
        tenantId: input.tenantId, customerName: input.customerName, customerPhone: input.customerPhone,
        customerNotes: input.customerNotes, serviceId: input.serviceId, professionalId: input.professionalId,
        startAt: input.startAt, endAt: input.endAt, status: "CONFIRMED"
      }));
    });
  }

  async professionalHasConflict(professionalId: string, startAt: Date, endAt: Date): Promise<boolean> {
    return this.manager.getRepository(Appointment)
      .createQueryBuilder("appointment")
      .where("appointment.professional_id = :professionalId", { professionalId })
      .andWhere("appointment.status IN ('PENDING', 'CONFIRMED')")
      .andWhere("appointment.start_at < :endAt", { endAt })
      .andWhere("appointment.end_at > :startAt", { startAt })
      .getExists();
  }

  private countAppointmentsForLocalDate(manager: EntityManager, tenantId: string, instant: Date, timezone: string): Promise<number> {
    return manager.getRepository(Appointment)
      .createQueryBuilder("appointment")
      .where("appointment.tenant_id = :tenantId", { tenantId })
      .andWhere("appointment.status IN ('PENDING', 'CONFIRMED')")
      .andWhere("appointment.start_at >= (date_trunc('day', :instant::timestamptz AT TIME ZONE :timezone) AT TIME ZONE :timezone)", { instant, timezone })
      .andWhere("appointment.start_at < ((date_trunc('day', :instant::timestamptz AT TIME ZONE :timezone) + interval '1 day') AT TIME ZONE :timezone)", { instant, timezone })
      .getCount();
  }

  private getDailyLimitLockKey(tenantId: string, instant: Date, timezone: string): string {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(instant);

    const values = Object.fromEntries(
      parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value])
    );

    return tenantId + ":" + values.year + "-" + values.month + "-" + values.day;
  }
}
