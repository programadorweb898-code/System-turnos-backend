export interface BusinessHourInterval {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
}

export const DEFAULT_APPOINTMENT_INTERVAL_MINUTES = 15;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const formatters = new Map<string, Intl.DateTimeFormat>();
function getLocalParts(date: Date, timezone: string) {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, weekday: "short", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    });
    formatters.set(timezone, formatter);
  }
  const parts = formatter.formatToParts(date);
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)])
  );
  const weekdayMap: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6
  };
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    weekday: weekdayMap[parts.find((part) => part.type === "weekday")?.value ?? ""],
    hour: values.hour,
    minute: values.minute,
    second: values.second
  };
}

function toMinutes(value: string): number {
  const [hours, minutes] = value.slice(0, 5).split(":").map(Number);
  return hours * 60 + minutes;
}

function usesValidInterval(interval: number): boolean {
  return Number.isInteger(interval) && interval >= 1 && interval <= 1440;
}

// Grilla local anclada a la hora de apertura de cada franja, no a medianoche.
// La duración del servicio es independiente. No aceptar segundos ni turnos
// que atraviesen un cambio de offset (hora local inexistente o retrocedida).
export function isWithinBusinessHours(
  startAt: Date,
  endAt: Date,
  businessHours: BusinessHourInterval[],
  timezone: string,
  appointmentIntervalMinutes = DEFAULT_APPOINTMENT_INTERVAL_MINUTES
): boolean {
  if (!usesValidInterval(appointmentIntervalMinutes)) return false;
  if (endAt <= startAt || startAt.getUTCMilliseconds() !== 0 || endAt.getUTCMilliseconds() !== 0) return false;
  const start = getLocalParts(startAt, timezone);
  const end = getLocalParts(endAt, timezone);

  if (start.year !== end.year || start.month !== end.month ||
      start.day !== end.day || start.weekday !== end.weekday ||
      start.second !== 0 || end.second !== 0) {
    return false;
  }

  const startMinutes = start.hour * 60 + start.minute;
  const endMinutes = end.hour * 60 + end.minute;
  if ((endMinutes - startMinutes) * MINUTE !== endAt.getTime() - startAt.getTime()) return false;

  return businessHours
    .filter((hour) => hour.dayOfWeek === start.weekday)
    .some((hour) => {
      const opening = toMinutes(hour.startTime);
      return startMinutes >= opening &&
        endMinutes <= toMinutes(hour.endTime) &&
        (startMinutes - opening) % appointmentIntervalMinutes === 0;
    });
}

// Las fechas de consulta son días civiles del tenant. Cada límite se resuelve
// por separado; sumar 24 horas devolvería un día incorrecto durante DST.
export function getLocalDayRange(day: Date, timezone: string): { start: Date; end: Date } {
  function boundary(naiveMidnight: number): Date {
    let lo = Math.floor((naiveMidnight - 2 * DAY) / MINUTE);
    let hi = Math.ceil((naiveMidnight + 2 * DAY) / MINUTE);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const p = getLocalParts(new Date(mid * MINUTE), timezone);
      const localDay = Date.UTC(p.year, p.month - 1, p.day);
      if (localDay < naiveMidnight) lo = mid + 1;
      else hi = mid;
    }
    return new Date(lo * MINUTE);
  }
  return { start: boundary(day.getTime()), end: boundary(day.getTime() + DAY) };
}

// Genera horas locales exactas: los saltos DST no inventan instantes; cuando
// una hora se repite se conservan ambos offsets si el turno cabe en su franja.
export function getBusinessHourStarts(
  day: Date,
  businessHours: BusinessHourInterval[],
  timezone: string,
  interval = DEFAULT_APPOINTMENT_INTERVAL_MINUTES
): Date[] {
  if (!usesValidInterval(interval)) return [];
  const base = day.getTime();
  // Observar offsets alrededor del día cubre el cambio típico de horario de
  // verano; los candidatos siempre se verifican con conversión inversa.
  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const instant = base + hours * 60 * MINUTE;
    const p = getLocalParts(new Date(instant), timezone);
    offsets.add(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - instant);
  }

  const starts = new Set<number>();
  for (const hour of businessHours) {
    if (hour.dayOfWeek !== day.getUTCDay()) continue;
    for (let minute = toMinutes(hour.startTime); minute < toMinutes(hour.endTime); minute += interval) {
      const wallClock = base + minute * MINUTE;
      for (const offset of offsets) {
        const candidate = wallClock - offset;
        const p = getLocalParts(new Date(candidate), timezone);
        if (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) === wallClock) {
          starts.add(candidate);
        }
      }
    }
  }
  return [...starts].sort((a, b) => a - b).map((instant) => new Date(instant));
}
