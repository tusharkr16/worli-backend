// Every business date and clock rule runs on IST, whatever the server or phone time zone is.
const IST_MS = 330 * 60000;
const DAY_MS = 864e5;

export const istDate = (ms = Date.now()) => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const istHM = (ms = Date.now()) => new Date(ms + IST_MS).toISOString().slice(11, 16);
export const istMs = (date, hm) => Date.parse(`${date}T${hm}:00+05:30`);
export const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS);
export const weekday = (date) => new Date(date + 'T00:00:00Z').getUTCDay(); // 0 = Sunday

// Orders for `date` lock at the cutoff on the evening before.
export const lockMsFor = (date, cutoff) => istMs(addDays(date, -1), cutoff);
export const isLocked = (date, cutoff, now = Date.now()) => now >= lockMsFor(date, cutoff);

// First date a consumer change can still affect: tomorrow before cutoff, the day after once it passes.
export function editableFrom(cutoff, now = Date.now()) {
  const today = istDate(now);
  return addDays(today, istHM(now) >= cutoff ? 2 : 1);
}
