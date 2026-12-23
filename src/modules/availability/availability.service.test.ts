import { AvailabilityService } from "./availability.service.js";

describe("AvailabilityService", () => {
  it("returns slots on the configured weekday and none on the next day", async () => {
    const tenantId = "tenant-1";
    const serviceId = "service-1";
    const professionalId = "professional-1";

    const repository = {
      getTenantTimezone: jest.fn().mockResolvedValue("UTC"),
      getContext: jest.fn().mockResolvedValue({
        tenant: {
          id: tenantId,
          timezone: "UTC",
          status: "published",
          maxDailyAppointments: 20,
          minimumBookingNoticeHours: 0
        },
        service: {
          id: serviceId,
          tenantId,
          duration: 30,
          status: "active"
        },
        businessHours: [
          { tenantId, dayOfWeek: 1, startTime: "09:00:00", endTime: "10:00:00" }
        ],
        professionals: [
          { id: professionalId, tenantId, name: "Profesional", status: "active" }
        ],
        appointments: [],
        blockedTimes: [],
        dailyAppointments: 0
      })
    } as unknown as ConstructorParameters<typeof AvailabilityService>[0];

    const service = new AvailabilityService(repository);

    const monday = await service.getAvailability({
      tenantId, serviceId, date: "2099-01-05", professionalId
    });

    const tuesday = await service.getAvailability({
      tenantId, serviceId, date: "2099-01-06", professionalId
    });

    expect(monday.length).toBeGreaterThan(0);
    expect(tuesday).toEqual([]);
  });

  it("respeta la duración, el descanso y la nueva grilla en zona local", async () => {
    const timezone = "America/Argentina/Buenos_Aires";
    const repository = {
      getTenantTimezone: jest.fn().mockResolvedValue(timezone),
      getContext: jest.fn().mockResolvedValue({
        tenant: { timezone, status: "published", maxDailyAppointments: 20, minimumBookingNoticeHours: 0, appointmentIntervalMinutes: 30 },
        service: { duration: 45 },
        businessHours: [
          { dayOfWeek: 1, startTime: "09:10", endTime: "10:30" },
          { dayOfWeek: 1, startTime: "13:05", endTime: "14:10" }
        ],
        professionals: [{ id: "professional-1", name: "Profesional" }],
        appointments: [], blockedTimes: [], dailyAppointments: 0
      })
    } as unknown as ConstructorParameters<typeof AvailabilityService>[0];
    const result = await new AvailabilityService(repository).getAvailability({
      tenantId: "tenant-1", serviceId: "service-1", date: "2099-01-05"
    });
    expect(result.map((slot) => slot.startAt.toISOString())).toEqual([
      "2099-01-05T12:10:00.000Z", "2099-01-05T12:40:00.000Z", "2099-01-05T16:05:00.000Z"
    ]);
    expect(result[0]!.endAt.toISOString()).toBe("2099-01-05T12:55:00.000Z");
  });

  it("does not return a professional during a professional-specific block", async () => {
    const repository = {
      getTenantTimezone: jest.fn().mockResolvedValue("UTC"),
      getContext: jest.fn().mockResolvedValue({
        tenant: {
          id: "tenant-1",
          timezone: "UTC",
          status: "published",
          maxDailyAppointments: 20,
          minimumBookingNoticeHours: 0
        },
        service: {
          id: "service-1",
          tenantId: "tenant-1",
          duration: 30,
          status: "active"
        },
        businessHours: [
          { tenantId: "tenant-1", dayOfWeek: 1, startTime: "09:00:00", endTime: "10:00:00" }
        ],
        professionals: [
          { id: "professional-1", tenantId: "tenant-1", name: "Profesional", status: "active" }
        ],
        appointments: [],
        blockedTimes: [
          {
            professionalId: "professional-1",
            startsAt: new Date("2099-01-05T09:00:00.000Z"),
            endsAt: new Date("2099-01-05T10:00:00.000Z")
          }
        ],
        dailyAppointments: 0
      })
    } as unknown as ConstructorParameters<typeof AvailabilityService>[0];

    const service = new AvailabilityService(repository);

    const result = await service.getAvailability({
      tenantId: "tenant-1",
      serviceId: "service-1",
      date: "2099-01-05",
      professionalId: "professional-1"
    });

    expect(result).toEqual([]);
  });
});
