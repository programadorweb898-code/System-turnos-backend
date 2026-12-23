import { getBusinessHourStarts, getLocalDayRange, isWithinBusinessHours } from "./appointment.time.js";

describe("intervalo de inicio en horas locales", () => {
  const tz = "America/Argentina/Buenos_Aires";
  const day = new Date("2030-01-07T00:00:00Z"); // lunes
  const hours = [
    { dayOfWeek: 1, startTime: "09:10", endTime: "12:00" },
    { dayOfWeek: 1, startTime: "13:05", endTime: "15:00" }
  ];
  const date = (time: string) => new Date(`2030-01-07T${time}:00Z`);
  it("ancla cada franja a su propia apertura y mantiene duración independiente", () => {
    const starts = getBusinessHourStarts(day, hours, tz, 30);
    expect(starts).toContainEqual(date("12:10"));
    expect(starts).toContainEqual(date("16:05"));
    expect(starts).not.toContainEqual(date("12:30"));
    expect(starts).not.toContainEqual(date("15:10"));
    expect(isWithinBusinessHours(date("12:40"), date("13:25"), hours, tz, 30)).toBe(true);
    expect(isWithinBusinessHours(date("12:30"), date("13:15"), hours, tz, 30)).toBe(false);
    expect(isWithinBusinessHours(date("14:40"), date("15:25"), hours, tz, 30)).toBe(false);
  });

  it("omite instantes inexistentes al cambiar a horario de verano", () => {
    const day = new Date("2030-03-10T00:00:00Z"); // domingo de cambio en NY
    const timezone = "America/New_York";
    const hours = [{ dayOfWeek: 0, startTime: "01:00", endTime: "05:00" }];
    const range = getLocalDayRange(day, timezone);
    expect(range.end.getTime() - range.start.getTime()).toBe(23 * 3_600_000);
    const slots = getBusinessHourStarts(day, hours, timezone, 45).map(x => x.toISOString());
    expect(slots).toEqual(["2030-03-10T06:00:00.000Z", "2030-03-10T06:45:00.000Z",
      "2030-03-10T07:15:00.000Z", "2030-03-10T08:00:00.000Z", "2030-03-10T08:45:00.000Z"]);
    expect(isWithinBusinessHours(new Date(slots[1]!), new Date("2030-03-10T07:15:00Z"),
      hours, timezone, 45)).toBe(false);
    expect(isWithinBusinessHours(new Date(slots[2]!), new Date("2030-03-10T07:45:00Z"),
      hours, timezone, 45)).toBe(true);
  });

  it("resuelve el día de 25 horas y la hora repetida sin cruzar el salto", () => {
    const day = new Date("2030-11-03T00:00:00Z");
    const timezone = "America/New_York";
    const hours = [{ dayOfWeek: 0, startTime: "01:00", endTime: "03:00" }];
    const range = getLocalDayRange(day, timezone);
    expect(range.end.getTime() - range.start.getTime()).toBe(25 * 3_600_000);
    const slots = getBusinessHourStarts(day, hours, timezone, 30);
    expect(slots).toContainEqual(new Date("2030-11-03T05:00:00Z"));
    expect(slots).toContainEqual(new Date("2030-11-03T06:00:00Z"));
    expect(isWithinBusinessHours(new Date("2030-11-03T05:30:00Z"),
      new Date("2030-11-03T06:00:00Z"), hours, timezone, 30)).toBe(false);
  });
});
