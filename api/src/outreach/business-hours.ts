/**
 * Godziny kontaktu (Europe/London, z uwzględnieniem GMT/BST): pon–czw 09:00–17:00, pt 09:00–15:00.
 * W weekend i w nocy nic nie wychodzi; przygotowywanie danych i kolejki działa bez ograniczeń.
 */
const TIMEZONE = 'Europe/London';
const OPEN_MINUTE = 9 * 60;
const CLOSE_MINUTE: Record<string, number> = { Mon: 1020, Tue: 1020, Wed: 1020, Thu: 1020, Fri: 900 };

const parts = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE,
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function londonTime(at: Date): { close: number | undefined; minute: number } {
  const map = Object.fromEntries(parts.formatToParts(at).map((part) => [part.type, part.value]));
  return { close: CLOSE_MINUTE[map.weekday ?? ''], minute: Number(map.hour) * 60 + Number(map.minute) };
}

export function isWithinContactWindow(at: Date): boolean {
  const { close, minute } = londonTime(at);
  return close !== undefined && minute >= OPEN_MINUTE && minute < close;
}

/** Początek najbliższego okna; w trakcie okna zwraca podaną chwilę. */
export function nextContactWindow(at: Date): Date {
  if (isWithinContactWindow(at)) return at;
  const quarter = 15 * 60 * 1000;
  let next = new Date(Math.ceil(at.getTime() / quarter) * quarter);
  while (!isWithinContactWindow(next)) next = new Date(next.getTime() + quarter);
  return next;
}

export function describeContactWindow(at: Date): string {
  return new Intl.DateTimeFormat('pl-PL', {
    timeZone: TIMEZONE,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  }).format(at);
}

/** Odstęp automatu: dzienny limit rozłożony na najkrótsze okno (6 h w piątek), bez salwy o 9:00. */
export function autoSpacingSeconds(intervalSeconds: number, dailyLimit: number): number {
  return Math.max(intervalSeconds, Math.floor((6 * 3600) / dailyLimit));
}

/** Planowane terminy kolejki: w oknach kontaktu, w stałych odstępach, najwyżej `dailyLimit` na dzień londyński. */
export function planSlots(count: number, from: Date, spacingSeconds: number, dailyLimit: number, sentToday = 0): Date[] {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
  const used = new Map([[day.format(from), sentToday]]);
  const slots: Date[] = [];
  let at = nextContactWindow(from);
  while (slots.length < count) {
    const key = day.format(at);
    if ((used.get(key) ?? 0) >= dailyLimit) {
      at = nextContactWindow(new Date(at.getTime() + 60 * 60 * 1000));
      continue;
    }
    slots.push(at);
    used.set(key, (used.get(key) ?? 0) + 1);
    at = nextContactWindow(new Date(at.getTime() + spacingSeconds * 1000));
  }
  return slots;
}
