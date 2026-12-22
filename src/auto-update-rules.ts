// Automatic updates, the rules (INSTALLER_PLAN.md "Automatic updates"):
// when a release may be installed and when the installation is in its quiet
// hours. Pure - no state, no I/O; the driver is auto-update.ts.
import { compareVersions, type ReleaseIndexEntry } from './releases';

// The installer's own Cron Trigger: every 10 minutes the cheap checks (a
// tick with nothing to do only reads the state - no KV write). The update
// itself is run by a Durable Object (auto-update-runner.ts), one step per
// alarm, back to back: about as fast as the setup page (a minute or two).
export const AUTO_UPDATE_CRON = '*/10 * * * *';
// The runner after a "retry" (the new installer not there yet), or while the lock is someone else's.
export const RUNNER_RETRY_MS = 15 * 1000;
// The runner's own safety net: an alarm this far ahead while a step runs,
// so a cut-off invocation (the installer's own deploy) carries on by itself.
export const RUNNER_SAFETY_MS = 60 * 1000;
// A tick wakes the runner again when no step went for this long.
export const WATCHDOG_MS = 5 * 60 * 1000;
export const DEFAULT_TIME_ZONE = 'Europe/Brussels';
// The quiet hours, in the installation's time zone: 03:00 up to 06:00.
export const WINDOW = { start: 3, end: 6 };
// A stable release waits this long after `released_at` (not when `urgent`).
export const WAIT_MS = 3 * 24 * 60 * 60 * 1000;
// No order or payment this long before an update starts.
export const QUIET_MS = 60 * 60 * 1000;
export const MAX_POSTPONE_DAYS = 14;
// Nights in a row without a quiet window before the owner gets a mail.
export const BLOCKED_NIGHTS_MAIL = 7;
// One tick at a time runs a step.
export const LOCK_MS = 5 * 60 * 1000;
// A step that keeps answering "retry" (the new installer not there yet): give up after this many tries.
export const MAX_RETRIES = 30;
// Self-hosted (the Node installer's own loop): image downloads take a while.
export const MAX_LOCAL_RETRIES = 60;
// Self-hosted, after its own update: the new installer should be up by then.
export const HANDOVER_MS = 30 * 60 * 1000;
// Compose mode: compose.yaml not applied by the host this long after it was
// written - its timer is missing (the page says what to add)...
export const COMPOSE_TIMER_MS = 60 * 60 * 1000;
// ...and this long: one mail to the owner.
export const COMPOSE_MAIL_MS = 24 * 60 * 60 * 1000;
// A manual update with a step this recent counts as under way.
export const MANUAL_ACTIVE_MS = 15 * 60 * 1000;

export function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The local date (YYYY-MM-DD) and time of `now` in `tz`.
export function localTime(now: Date, tz: string): { date: string; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

export const inWindow = (now: Date, tz: string) => {
  const { hour } = localTime(now, tz);
  return hour >= WINDOW.start && hour < WINDOW.end;
};

// The night a moment belongs to: its local date (the window is within one date).
export const nightOf = (now: Date, tz: string) => localTime(now, tz).date;

export function previousNight(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// When the window opens next (now, when it is open), to the half hour.
export function nextWindow(now: Date, tz: string): Date {
  if (inWindow(now, tz)) return now;
  const step = 30 * 60 * 1000;
  let at = Math.ceil(now.getTime() / step) * step;
  for (let i = 0; i < 2 * 24 * 3; i++, at += step) if (inWindow(new Date(at), tz)) return new Date(at);
  return new Date(at);
}

// From when a release may be installed automatically: `released_at` plus
// the wait, or at once when urgent. Null: no usable date.
export function installableFrom(entry: ReleaseIndexEntry): number | null {
  const released = Date.parse(entry.released_at);
  if (entry.urgent === true) return Number.isNaN(released) ? 0 : released;
  return Number.isNaN(released) ? null : released + WAIT_MS;
}

// Of the releases newer than the installed one: the newest that may be
// installed now (`target`), and the newest of all, with from when (`newest`).
export function pickRelease(entries: ReleaseIndexEntry[], installed: string, now: Date): { target?: ReleaseIndexEntry; newest?: { entry: ReleaseIndexEntry; from: number | null } } {
  const newer = entries.filter((e) => compareVersions(e.version, installed) > 0).sort((a, b) => compareVersions(b.version, a.version));
  const target = newer.find((e) => {
    const from = installableFrom(e);
    return from !== null && from <= now.getTime();
  });
  return { target, newest: newer[0] ? { entry: newer[0], from: installableFrom(newer[0]) } : undefined };
}
