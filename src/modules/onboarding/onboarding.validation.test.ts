import { inspectDraft, onboardingDraftSchema } from "./onboarding.validation.js";

describe("Validación de borradores", () => {
  it("marca campos faltantes sin inventar valores", () => {
    expect(inspectDraft({ name:"Ejemplo" }).missingFields).toContain("services");
    expect(inspectDraft({ maxDailyAppointments:0, minimumBookingNoticeHours:0 }).missingFields)
      .not.toContain("maxDailyAppointments");
  });
  it("no admite datos fuera del esquema ni intervalos fuera del contrato", () => {
    expect(onboardingDraftSchema.safeParse({ role:"ADMIN" }).success).toBe(false);
    expect(onboardingDraftSchema.safeParse({ appointmentIntervalMinutes:0 }).success).toBe(false);
    expect(onboardingDraftSchema.safeParse({ businessHours:[{dayOfWeek:7,startTime:"09:00",endTime:"11:00"}] }).success).toBe(false);
    expect(onboardingDraftSchema.safeParse({ customerFields:["dni"] }).success).toBe(false);
  });
  it("detecta nombres duplicados, horarios superpuestos y servicio sin franja suficientemente larga", () => {
    const result = inspectDraft({
      services:[{name:"Corte",duration:30},{name:"corte",duration:90}],
      professionals:[{name:"Uno",serviceNames:["Corte"]},{name:"uno",serviceNames:["Otro"]}],
      businessHours:[
        {dayOfWeek:1,startTime:"09:00",endTime:"10:00"},
        {dayOfWeek:1,startTime:"09:30",endTime:"10:15"}
      ],
      customerFields:["name"]
    });
    expect(result.validationErrors).toEqual(expect.arrayContaining([
      "Hay servicios con nombres duplicados.", "Hay profesionales con nombres duplicados.",
      "Una asignación referencia un servicio inexistente.",
      "Los horarios de atención del mismo día se superponen.",
      "Hay servicios que no caben en ninguna franja de atención.",
      "Los datos del cliente deben incluir nombre y teléfono, sin duplicados."
    ]));
  });
});
