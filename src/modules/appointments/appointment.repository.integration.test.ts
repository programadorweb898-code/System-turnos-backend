import { AppDataSource } from "../../database/data-source.js";
import { TenantService } from "../tenant/tenant.service.js";
import { AppointmentRepository, AppointmentScheduleChangedError } from "./appointment.repository.js";
import { ConfigurationRepository } from "../configuration/configuration.repository.js";
import { ConfigurationService } from "../configuration/configuration.service.js";

describe("AppointmentRepository.create", () => {
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const serviceId = "22222222-2222-4222-8222-222222222222";
  const professionalId = "33333333-3333-4333-8333-333333333333";

  beforeAll(async () => {
    await AppDataSource.initialize();

    await AppDataSource.query(
      "DELETE FROM appointments WHERE tenant_id = $1",
      [tenantId]
    );
    await AppDataSource.query(
      "DELETE FROM blocked_times WHERE tenant_id = $1",
      [tenantId]
    );
    await AppDataSource.query(
      "DELETE FROM services WHERE id = $1",
      [serviceId]
    );
    await AppDataSource.query(
      "DELETE FROM employees WHERE id = $1",
      [professionalId]
    );
    await AppDataSource.query(
      "DELETE FROM business_hours WHERE tenant_id = $1",
      [tenantId]
    );
    await AppDataSource.query(
      "DELETE FROM tenants WHERE id = $1",
      [tenantId]
    );

    await AppDataSource.query(
      `INSERT INTO tenants (id, name, slug, timezone, status, max_daily_appointments)
       VALUES ($1, 'Race test tenant', 'race-test', 'UTC', 'published', 1)`,
      [tenantId]
    );
    await AppDataSource.query(
      `INSERT INTO services (id, tenant_id, name, duration, status)
       VALUES ($1, $2, 'Race test service', 30, 'active')`,
      [serviceId, tenantId]
    );
    await AppDataSource.query(
      `INSERT INTO employees (id, tenant_id, name, status)
       VALUES ($1, $2, 'Race test professional', 'active')`,
      [professionalId, tenantId]
    );
    for (let day = 0; day < 7; day++) {
      await AppDataSource.query(
        "INSERT INTO business_hours (tenant_id, day_of_week, start_time, end_time) VALUES ($1, $2, '09:00', '17:00')",
        [tenantId, day]
      );
    }
  });

  afterAll(async () => {
    await AppDataSource.query(
      "DELETE FROM appointments WHERE tenant_id = $1",
      [tenantId]
    );
    await AppDataSource.query(
      "DELETE FROM blocked_times WHERE tenant_id = $1",
      [tenantId]
    );
    await AppDataSource.query(
      "DELETE FROM services WHERE id = $1",
      [serviceId]
    );
    await AppDataSource.query(
      "DELETE FROM employees WHERE id = $1",
      [professionalId]
    );
    await AppDataSource.query(
      "DELETE FROM business_hours WHERE tenant_id = $1",
      [tenantId]
    );
    await AppDataSource.query(
      "DELETE FROM tenants WHERE id = $1",
      [tenantId]
    );

    await AppDataSource.destroy();
  });

  it("allows only one concurrent appointment when the daily limit is one", async () => {
    const repository = new AppointmentRepository(AppDataSource);
    const startAt = new Date("2099-10-01T12:00:00.000Z");

    const inputs = [0, 1].map((offset) => ({
      tenantId,
      customerName: `Customer ${offset}`,
      customerPhone: `+549110000000${offset}`,
      customerNotes: null,
      serviceId,
      professionalId,
      startAt: new Date(startAt.getTime() + offset * 60 * 60 * 1000),
      endAt: new Date(startAt.getTime() + (offset * 60 + 30) * 60 * 1000),
      timezone: "UTC",
      maxDailyAppointments: 1
    }));

    const results = await Promise.allSettled(
      inputs.map((input) => repository.create(input))
    );

    const fulfilled = results.filter(
      (result) => result.status === "fulfilled"
    );
    const rejected = results.filter(
      (result) => result.status === "rejected"
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(
      rejected[0].reason?.constructor.name
    ).toBe("AppointmentDailyLimitError");

    const [{ count }] = await AppDataSource.query(
      `SELECT COUNT(*)::int AS count
       FROM appointments
       WHERE tenant_id = $1
         AND status IN ('PENDING', 'CONFIRMED')`,
      [tenantId]
    );

    expect(Number(count)).toBe(1);
  });

  it("revalida el intervalo después de un cambio de configuración y conserva reservas existentes", async () => {
    const repository = new AppointmentRepository(AppDataSource);
    const first = new Date("2099-10-06T12:15:00.000Z");
    const oldOffer = new Date("2099-10-07T12:15:00.000Z");
    const input = {
      tenantId, serviceId, professionalId, customerName: "Cliente", customerPhone: "123",
      customerNotes: null, timezone: "UTC", maxDailyAppointments: 1
    };
    const existing = await repository.create({
      ...input, startAt: first, endAt: new Date(first.getTime() + 30 * 60_000)
    });
    try {
      const tenant = await new TenantService().update(tenantId, { appointmentIntervalMinutes: 30 });
      expect(tenant.appointmentIntervalMinutes).toBe(30);
      expect(tenant.maxDailyAppointments).toBe(1);
      await expect(repository.create({
        ...input, startAt: oldOffer, endAt: new Date(oldOffer.getTime() + 30 * 60_000)
      })).rejects.toBeInstanceOf(AppointmentScheduleChangedError);
      const [{ start_at }] = await AppDataSource.query("SELECT start_at FROM appointments WHERE id = $1", [existing.id]);
      expect(start_at).toEqual(first);
    } finally {
      await AppDataSource.query("UPDATE tenants SET appointment_interval_minutes = 15 WHERE id = $1", [tenantId]);
    }
  });

  it("rejects an appointment when the professional is blocked", async () => {
    const repository = new AppointmentRepository(AppDataSource);
    const startAt = new Date("2099-10-02T12:00:00.000Z");

    await AppDataSource.query(
      `INSERT INTO blocked_times (tenant_id, professional_id, starts_at, ends_at, reason)
       VALUES ($1, $2, $3, $4, 'Vacation')`,
      [
        tenantId,
        professionalId,
        startAt,
        new Date(startAt.getTime() + 60 * 60 * 1000)
      ]
    );

    const input = {
      tenantId,
      customerName: "Blocked customer",
      customerPhone: "+5491100000010",
      customerNotes: null,
      serviceId,
      professionalId,
      startAt: new Date(startAt.getTime() + 15 * 60 * 1000),
      endAt: new Date(startAt.getTime() + 45 * 60 * 1000),
      timezone: "UTC",
      maxDailyAppointments: 1
    };

    await expect(repository.create(input)).rejects.toMatchObject({
      message: "El profesional está bloqueado en el horario seleccionado."
    });
  });

  it("detects a conflicting appointment for a professional", async () => {
    const appointmentRepository = new AppointmentRepository(AppDataSource);
    const configurationRepository = new ConfigurationRepository();
    const appointmentStart = new Date("2099-11-01T12:00:00.000Z");
    const appointmentEnd = new Date("2099-11-01T12:30:00.000Z");
    const blockedStart = new Date("2099-11-01T12:15:00.000Z");
    const blockedEnd = new Date("2099-11-01T13:00:00.000Z");

    await appointmentRepository.create({
      tenantId,
      customerName: "Blocked customer",
      customerPhone: "+5491100000020",
      customerNotes: null,
      serviceId,
      professionalId,
      startAt: appointmentStart,
      endAt: appointmentEnd,
      timezone: "UTC",
      maxDailyAppointments: 1
    });

    const conflicts = await configurationRepository.findAppointmentsOverlappingBlockedTime(
      tenantId,
      professionalId,
      blockedStart,
      blockedEnd
    );

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      customerName: "Blocked customer",
      startAt: appointmentStart,
      endAt: appointmentEnd
    });
  });
  it.each([
    { scope: "professional", professionalIdForBlock: professionalId, day: "01" },
    { scope: "tenant", professionalIdForBlock: null, day: "02" }
  ])("never confirms an overlapping booking and $scope block concurrently", async ({
    professionalIdForBlock,
    day
  }) => {
    const bookingRepository = new AppointmentRepository(AppDataSource);
    const configurationService = new ConfigurationService();
    const startAt = new Date(`2099-12-${day}T12:00:00.000Z`);
    const endAt = new Date(startAt.getTime() + 30 * 60_000);

    const results = await Promise.allSettled([
      bookingRepository.create({
        tenantId,
        customerName: "Concurrent customer",
        customerPhone: "+5491100000030",
        customerNotes: null,
        serviceId,
        professionalId,
        startAt,
        endAt,
        timezone: "UTC",
        maxDailyAppointments: 1
      }),
      configurationService.createBlockedTime({
        tenantId,
        professionalId: professionalIdForBlock,
        startsAt: startAt,
        endsAt: endAt
      })
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);

    const [{ count: bookingCount }] = await AppDataSource.query(
      "SELECT COUNT(*)::int AS count FROM appointments WHERE tenant_id = $1 AND start_at = $2",
      [tenantId, startAt]
    );
    const [{ count: blockCount }] = await AppDataSource.query(
      "SELECT COUNT(*)::int AS count FROM blocked_times WHERE tenant_id = $1 AND starts_at = $2",
      [tenantId, startAt]
    );

    expect(Number(bookingCount) + Number(blockCount)).toBe(1);
  });
});
