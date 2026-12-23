import { EntityManager, MoreThan, Repository } from "typeorm";
import { AppDataSource } from "../../database/data-source.js";
import { Tenant } from "../../database/entities/tenant.entity.js";
import { Service } from "../../database/entities/service.entity.js";
import { Employee } from "../../database/entities/employee.entity.js";
import { BusinessHour } from "../../database/entities/business-hour.entity.js";
import { ProfessionalService } from "../../database/entities/professional-service.entity.js";
import { isValidTimezone, SLUG_PATTERN } from "./tenant.validation.js";
import { TenantPublicationRequirements, TenantStatus, UpdateTenantInput } from "./tenant.types.js";

export class TenantRepository {
  private readonly manager: EntityManager;

  // Se recibe un EntityManager y no un DataSource para que este repositorio
  // pueda participar de una transaccion externa: el alta de un negocio y su
  // usuario administrador tienen que ser atomicos.
  constructor(manager: EntityManager = AppDataSource.manager) {
    this.manager = manager;
  }

  private get repository(): Repository<Tenant> {
    return this.manager.getRepository(Tenant);
  }

  findById(id: string): Promise<Tenant | null> {
    return this.repository.findOne({ where: { id } });
  }

  findBySlug(slug: string): Promise<Tenant | null> {
    return this.repository.findOne({ where: { slug } });
  }

  async create(
    name: string,
    slug: string,
    timezone: string,
    maxDailyAppointments = 20,
    minimumBookingNoticeHours = 0
  ): Promise<Tenant> {
    const tenant = this.repository.create({
      name,
      slug,
      timezone,
      maxDailyAppointments,
      minimumBookingNoticeHours,
      status: "draft"
    });
    return this.repository.save(tenant);
  }

  async update(tenant: Tenant, input: UpdateTenantInput): Promise<Tenant> {
    return this.manager.transaction(async (manager) => {
      // Serializar cambios de grilla con creación y reprogramación de turnos.
      // Actualizar sólo los campos solicitados evita pisar cambios paralelos.
      await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        "booking-and-blocked-time:" + tenant.id
      ]);
      const repository = manager.getRepository(Tenant);
      const patch = {
        ...(input.name !== undefined ? { name: tenant.name } : {}),
        ...(input.slug !== undefined ? { slug: tenant.slug } : {}),
        ...(input.timezone !== undefined ? { timezone: tenant.timezone } : {}),
        ...(input.maxDailyAppointments !== undefined ? { maxDailyAppointments: tenant.maxDailyAppointments } : {}),
        ...(input.minimumBookingNoticeHours !== undefined ? { minimumBookingNoticeHours: tenant.minimumBookingNoticeHours } : {}),
        ...(input.appointmentIntervalMinutes !== undefined ? { appointmentIntervalMinutes: tenant.appointmentIntervalMinutes } : {})
      };
      await repository.update(tenant.id, patch);
      return repository.findOneByOrFail({ id: tenant.id });
    });
  }

  async updateStatus(id: string, status: TenantStatus): Promise<void> {
    await this.repository.update({ id }, { status });
  }

  countActiveServices(tenantId: string): Promise<number> {
    return this.manager.getRepository(Service).count({
      where: { tenantId, status: "active", duration: MoreThan(0) }
    });
  }

  countActiveProfessionals(tenantId: string): Promise<number> {
    return this.manager.getRepository(Employee).count({
      where: { tenantId, status: "active" }
    });
  }

  countValidBusinessHours(tenantId: string): Promise<number> {
    return this.manager.getRepository(BusinessHour)
      .createQueryBuilder("businessHour")
      .where("businessHour.tenant_id = :tenantId", { tenantId })
      .andWhere("businessHour.day_of_week >= 0")
      .andWhere("businessHour.day_of_week <= 6")
      .andWhere("businessHour.end_time > businessHour.start_time")
      .getCount();
  }

  async findPublicationRequirements(
    tenant: Tenant
  ): Promise<TenantPublicationRequirements> {
    const [activeServices, activeProfessionals, businessHours, eligibleAssignments] =
      await Promise.all([
        this.countActiveServices(tenant.id),
        this.countActiveProfessionals(tenant.id),
        this.countValidBusinessHours(tenant.id),
        this.countEligibleAssignments(tenant.id)
      ]);

    return {
      hasName: tenant.name.trim().length > 0,
      hasValidSlug: SLUG_PATTERN.test(tenant.slug),
      hasValidTimezone: isValidTimezone(tenant.timezone),
      hasActiveService: activeServices > 0,
      hasActiveProfessional: activeProfessionals > 0,
      hasEligibleAssignment: eligibleAssignments > 0,
      hasBusinessHours: businessHours > 0
    };
  }

  private countEligibleAssignments(tenantId: string): Promise<number> {
    return this.manager
      .getRepository(ProfessionalService)
      .createQueryBuilder("assignment")
      .innerJoin(Employee, "employee", "employee.id = assignment.professional_id")
      .innerJoin(Service, "service", "service.id = assignment.service_id")
      .where("assignment.tenant_id = :tenantId", { tenantId })
      .andWhere("employee.tenant_id = :tenantId", { tenantId })
      .andWhere("service.tenant_id = :tenantId", { tenantId })
      .andWhere("employee.status = :employeeStatus", { employeeStatus: "active" })
      .andWhere("service.status = :serviceStatus", { serviceStatus: "active" })
      .andWhere("service.duration > 0")
      .getCount();
  }
}
