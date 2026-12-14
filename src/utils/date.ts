export const IST_TIMEZONE = 'Asia/Kolkata';

/**
 * Parse a scheduling input. Accepts a full ISO string with offset/Z, or a
 * "YYYY-MM-DDTHH:mm" local value which is interpreted as IST (UTC+05:30, no DST).
 */
export function parseIstDateTime(input: string): Date | null {
  const value = input.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) {
    const d = new Date(`${value.length === 16 ? `${value}:00` : value}+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatIst(date: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIMEZONE,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}
