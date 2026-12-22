// Automatic updates (INSTALLER_PLAN.md "Automatic updates", decisions of
// 2026-12-22): always on, no off switch - only "Uitstellen" for up to 14
// days. The installer's Cron Trigger (index.ts `scheduled`) calls
// autoUpdateTick: in the quiet hours, once a stable release is 3 days old
// (or urgent) and the installation is quiet, it starts the update and then
// runs one step per tick - the same steps, through the same driveStep, as
// the setup page. A tick with nothing to do reads the state and returns
// without writing (Free plan: 1,000 KV writes a day).
//
// Cloudflare installations only: Kubernetes/compose come later.
import type { Env } from './env';
import { Cloudflare } from './cloudflare';
import { MESSAGES, type Locale, type Messages } from './i18n';
import { installable, releaseIndexFor, type ReleaseIndexEntry } from './releases';
import { deployedName, INSTALLER_KEY_SECRET, loadState, publicUrl, saveState, selfHosted, unsealValue, type AutoUpdateState, type InstallerState } from './state';
import { driveStep, nextStep, selectRelease } from './steps';
import {
  BLOCKED_NIGHTS_MAIL,
  DEFAULT_TIME_ZONE,
  inWindow,
  LOCK_MS,
  MANUAL_ACTIVE_MS,
  MAX_POSTPONE_DAYS,
  MAX_RETRIES,
  nextWindow,
  nightOf,
  pickRelease,
  previousNight,
  QUIET_MS,
  RUNNER_RETRY_MS,
  COMPOSE_MAIL_MS,
  COMPOSE_TIMER_MS,
  HANDOVER_MS,
  MAX_LOCAL_RETRIES,
  validTimeZone,
  WATCHDOG_MS,
  WINDOW,
} from './auto-update-rules';
import type { MailConfig } from './mail';
import { PORT } from './kubernetes/manifests';
import { DEFAULT_COMPOSE_COMMAND } from './docker/compose-steps';

export type TickAction = 'none' | 'locked' | 'busy' | 'started' | 'step' | 'retry' | 'done' | 'failed' | 'resumed' | 'running' | 'kicked' | 'waiting' | 'handover';
export interface TickResult {
  action: TickAction;
  detail?: string;
}

const timeZoneOf = (state: InstallerState) => state.autoUpdate?.timeZone ?? DEFAULT_TIME_ZONE;
const textsOf = (state: InstallerState): Messages => MESSAGES[state.autoUpdate?.locale ?? 'nl'];
const tokenRemembered = (state: InstallerState) => !!(state.cloudflare?.remember && state.cloudflare.token);
// What an update needs to run unattended: on Cloudflare the remembered
// token; self-hosted the installer's own access (in-cluster account, socket, folder).
const canRunUnattended = (state: InstallerState) => (selfHosted(state) ? true : tokenRemembered(state));
// An update may run here at all: on Cloudflare (the cron, the runner), or
// self-hosted by the Node installer's own timer (auto-update-local.ts).
const drivable = (env: Env, state: InstallerState) => (selfHosted(state) ? !!env.AUTO_UPDATE_LOCAL : !!state.cloudflare);
const hasRunner = (env: Env) => !!(env.AUTO_UPDATE_LOCAL || env.AUTO_UPDATE_RUNNER);

// Compose mode: compose.yaml written for the update, not applied by the host yet.
export function composeWaitingSince(state: InstallerState): string | null {
  if (!state.docker?.compose || !state.autoUpdate?.running) return null;
  const written = state.steps['compose:write'];
  if (written?.status !== 'done' || state.steps['compose:apply']?.status === 'done') return null;
  return written.at;
}
// The installer's own Worker (what its own update uploads over).
const ownScript = (state: InstallerState) => state.installerScript ?? state.behindArcanum?.script ?? deployedName(state, 'arcanum-installer');

// Why an installation isn't updated by itself, if it isn't. For the console
// (bff → /installer/api/auto-update) and the page.
export type AutoUpdateReason = 'notInstalled' | 'channel' | 'token' | 'schedule' | 'composeTimer' | 'paused' | 'failed' | 'postponed';

export function autoUpdateStatus(state: InstallerState, now = new Date()) {
  const auto = state.autoUpdate ?? {};
  const postponed = auto.postponedUntil && Date.parse(auto.postponedUntil) > now.getTime() ? auto.postponedUntil : undefined;
  const composeSince = composeWaitingSince(state);
  const reason: AutoUpdateReason | undefined = !state.installed
    ? 'notInstalled'
    : state.instance?.channel === 'dev'
      ? 'channel'
      : !canRunUnattended(state)
        ? 'token'
        : auto.schedule && !selfHosted(state)
          ? 'schedule'
          : composeSince && now.getTime() - Date.parse(composeSince) > COMPOSE_TIMER_MS
            ? 'composeTimer'
            : auto.paused
            ? 'paused'
            : auto.failure && !auto.running
              ? 'failed'
              : postponed
                ? 'postponed'
                : undefined;
  return {
    ok: !reason,
    ...(reason ? { reason } : {}),
    ...(postponed ? { postponedUntil: postponed } : {}),
    ...(auto.last ? { lastUpdate: auto.last } : {}),
    ...(auto.schedule ? { scheduleError: auto.schedule.detail } : {}),
    timeZone: timeZoneOf(state),
    window: { start: `${String(WINDOW.start).padStart(2, '0')}:00`, end: `${String(WINDOW.end).padStart(2, '0')}:00` },
    updatedMail: auto.updatedMail !== false,
    mailConfigured: !!state.mail,
    running: auto.running ? { version: auto.running.version, startedAt: auto.running.startedAt } : null,
    failure: auto.failure ? { version: auto.failure.version, count: auto.failure.count, step: auto.failure.step, detail: auto.failure.detail, at: auto.failure.at } : null,
    blockedNights: auto.blocked && auto.blocked.nights > 0 ? { nights: auto.blocked.nights, since: auto.blocked.first } : null,
    // Self-hosted: which kind (the page's texts), and compose.yaml waiting for the host since when.
    platform: state.kubernetes ? 'kubernetes' : state.docker?.compose ? 'compose' : state.docker ? 'docker' : 'cloudflare',
    composeWaitingSince: composeSince,
  };
}

// Compose mode: what the owner's host runs every 10 minutes in the folder
// with compose.yaml - for cron, and as a systemd service and timer.
export function composeTimerLines(command: string, folder: string | null) {
  const dir = folder || '/path/to/arcanum';
  return {
    folder,
    command,
    cron: `*/10 * * * * cd ${dir} && ${command}`,
    systemdService: `[Unit]\nDescription=Arcanum: apply compose.yaml\n\n[Service]\nType=oneshot\nWorkingDirectory=${dir}\nExecStart=/bin/sh -c '${command}'`,
    systemdTimer: `[Unit]\nDescription=Arcanum: apply compose.yaml every 10 minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=10min\n\n[Install]\nWantedBy=timers.target`,
  };
}

// The status, plus what the page shows: when the window opens next, and the
// release waiting (from when it will be installed).
export async function autoUpdateInfo(env: Env, state: InstallerState, now = new Date()) {
  const status = autoUpdateStatus(state, now);
  let pending: { version: string; installFrom: string | null; urgent: boolean; notesUrl: string } | null = null;
  if (state.installed && state.instance?.channel !== 'dev') {
    try {
      const { newest } = pickRelease(installable(await releaseIndexFor(env.RELEASES_INDEX_URL, 'stable')), state.installed.version, now);
      if (newest) pending = { version: newest.entry.version, installFrom: newest.from === null ? null : new Date(newest.from).toISOString(), urgent: newest.entry.urgent === true, notesUrl: newest.entry.notes_url };
    } catch (err) {
      console.warn('arcanum-installer: releases.json unreadable', (err as Error).message);
    }
  }
  const compose = state.docker?.compose ? composeTimerLines(env.COMPOSE_COMMAND || DEFAULT_COMPOSE_COMMAND, env.COMPOSE_HOST_DIR ?? null) : null;
  return { ...status, nextWindow: nextWindow(now, timeZoneOf(state)).toISOString(), pending, compose };
}

// The page's settings (POST /api/auto-update): { postponeDays } (0 cancels,
// at most 14), { timeZone }, { updatedMail }, { resume: true } (after a
// pause). The owner's mails go out in the language of the page that saved them.
export function autoUpdateSettings(state: InstallerState, input: Record<string, unknown>, t: Messages, locale: Locale, now = new Date()): { ok: true } | { error: string } {
  const auto: AutoUpdateState = { ...state.autoUpdate };
  if (input.postponeDays !== undefined) {
    const days = Number(input.postponeDays);
    if (!Number.isFinite(days) || days < 0) return { error: t.auto.badDays(MAX_POSTPONE_DAYS) };
    if (days === 0) delete auto.postponedUntil;
    else auto.postponedUntil = new Date(now.getTime() + Math.min(Math.ceil(days), MAX_POSTPONE_DAYS) * 24 * 60 * 60 * 1000).toISOString();
  }
  if (input.timeZone !== undefined) {
    if (!validTimeZone(input.timeZone)) return { error: t.auto.badTimeZone(String(input.timeZone)) };
    auto.timeZone = String(input.timeZone).trim();
  }
  if (input.updatedMail !== undefined) {
    if (typeof input.updatedMail !== 'boolean') return { error: t.auto.badSetting };
    auto.updatedMail = input.updatedMail;
  }
  if (input.resume === true) {
    delete auto.paused;
    delete auto.failure;
  }
  auto.locale = locale;
  state.autoUpdate = auto;
  return { ok: true };
}

// Who gets the mails: the owner the bootstrapper named, and every admin
// address (not a "*@domain" entry).
export function recipientsOf(state: InstallerState): string[] {
  const list = [state.bootstrap?.owner.email ?? '', ...(state.admins ?? '').split(/[,;\s]+/)].map((a) => a.trim().toLowerCase());
  return [...new Set(list.filter((a) => /^[^@\s*]+@[^@\s]+\.[^@\s]+$/.test(a)))];
}

// Through the installation's own mailer (a service binding the installer
// gives itself) with its MAIL_CONFIG, like the backend sends. False when it
// can't: no mail set up, no binding yet, the mailer refused.
// Another Worker of the installation: on Cloudflare through the service
// binding the installer gave itself; self-hosted over the cluster's or the
// containers' network, by its Service / container name. Null: not reachable yet.
export function serviceOf(env: Env, state: InstallerState, logical: 'arcanum-backend' | 'arcanum-mailer'): ((path: string, init?: RequestInit) => Promise<Response>) | null {
  if (selfHosted(state)) {
    const base = `http://${deployedName(state, 'arcanum-x').replace(/-x$/, '')}-${logical.replace(/^arcanum-/, '')}:${PORT}`;
    return (path, init) => fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  }
  const binding = logical === 'arcanum-backend' ? env.ARCANUM_BACKEND_SERVICE : env.ARCANUM_MAILER_SERVICE;
  return binding ? (path, init) => binding.fetch(`https://${logical}${path}`, init) : null;
}

export async function mailOwners(env: Env, state: InstallerState, subject: string, text: string): Promise<boolean> {
  const to = recipientsOf(state);
  const mailer = serviceOf(env, state, 'arcanum-mailer');
  if (!state.mail || !mailer || !to.length || !state.secrets) return false;
  try {
    const { provider, credentials, ...settings } = JSON.parse(await unsealValue(env, state, state.mail.config)) as MailConfig & { credentials?: Record<string, unknown> };
    const key = (JSON.parse(await unsealValue(env, state, state.secrets)) as Record<string, string>).MAILER_INTERNAL_KEY;
    if (!key) return false;
    const res = await mailer('/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ message: { to, subject, text, fromName: 'Arcanum' }, provider: { ...(credentials ?? settings), type: provider } }),
    });
    if (!res.ok) console.warn('arcanum-installer: the mailer refused', res.status, await res.text().catch(() => ''));
    return res.ok;
  } catch (err) {
    console.warn('arcanum-installer: mail not sent', (err as Error).message);
    return false;
  }
}

type Quiet = { ok: true; fallback?: true } | { ok: false; reason: 'shift' | 'activity' | 'unknown' };

// "Is it quiet?": no open shift, no order or payment in the last hour -
// asked of the backend (GET /internal/activity, the shared installer key).
// An installation that can't tell yet (no binding, no key, an older backend:
// 404) gets the window only - so the first automatic update can happen.
export async function quietCheck(env: Env, state: InstallerState, now: Date): Promise<Quiet> {
  const key = state.secrets ? (JSON.parse(await unsealValue(env, state, state.secrets)) as Record<string, string>)[INSTALLER_KEY_SECRET] : undefined;
  const backend = serviceOf(env, state, 'arcanum-backend');
  if (!backend || !key) {
    console.log('arcanum-installer: no activity check yet (binding or key missing) - the window only');
    return { ok: true, fallback: true };
  }
  let res: Response;
  try {
    res = await backend('/internal/activity', { headers: { 'X-Installer-Key': key } });
  } catch (err) {
    console.warn('arcanum-installer: activity check failed', (err as Error).message);
    return { ok: false, reason: 'unknown' };
  }
  if (res.status === 404) {
    console.log('arcanum-installer: the backend has no activity check yet - the window only');
    return { ok: true, fallback: true };
  }
  if (!res.ok) {
    console.warn('arcanum-installer: activity check answered', res.status);
    return { ok: false, reason: 'unknown' };
  }
  const body = (await res.json().catch(() => null)) as { openShifts?: unknown; lastActivityAt?: unknown } | null;
  if (!body || typeof body.openShifts !== 'number') return { ok: false, reason: 'unknown' };
  if (body.openShifts > 0) return { ok: false, reason: 'shift' };
  const last = typeof body.lastActivityAt === 'string' ? Date.parse(body.lastActivityAt) : NaN;
  if (!Number.isNaN(last) && now.getTime() - last < QUIET_MS) return { ok: false, reason: 'activity' };
  return { ok: true };
}

// A manual update under way ("Nu bijwerken"): a release chosen, not
// installed, a step run recently.
function manualUpdateActive(state: InstallerState, now: Date): boolean {
  if (!state.release || state.release.version === state.installed?.version) return false;
  return Object.values(state.steps).some((s) => now.getTime() - Date.parse(s.at) < MANUAL_ACTIVE_MS);
}

const installerLink = (state: InstallerState) => {
  const url = publicUrl(state);
  return url && state.behindArcanum ? `${url}/installer/` : url ?? '';
};

export async function autoUpdateTick(env: Env, now = new Date()): Promise<TickResult> {
  const state = await loadState(env);
  if (!state.installed || !drivable(env, state) || state.instance?.channel === 'dev') return { action: 'none' };
  const auto = state.autoUpdate ?? {};
  const t = textsOf(state);
  const a = t.auto;

  if (auto.lock && Date.parse(auto.lock) > now.getTime()) return { action: auto.running && hasRunner(env) ? 'running' : 'locked' };

  // The postponement is over: updates resume by themselves, and the owner hears so.
  if (auto.postponedUntil && Date.parse(auto.postponedUntil) <= now.getTime() && !auto.running) {
    delete auto.postponedUntil;
    state.autoUpdate = auto;
    await saveState(env, state);
    await mailOwners(env, state, a.mailResumedSubject, a.mailResumedText(installerLink(state)));
    return { action: 'resumed' };
  }

  if (auto.running) {
    // The runner (a Durable Object) runs the steps back to back; the tick is
    // its watchdog: it wakes it when it hasn't taken the update over yet
    // (started by a tick, or by an installer without it), or when no step
    // went for 5 minutes (a deploy cut it off, say). No KV write.
    // Self-hosted: the Node installer runs it in-process - a new process
    // (after its own update, a restart) picks it up at its first tick.
    if (env.AUTO_UPDATE_LOCAL) {
      if (env.AUTO_UPDATE_LOCAL.busy()) return { action: 'running' };
      env.AUTO_UPDATE_LOCAL.kick();
      return { action: 'kicked' };
    }
    if (env.AUTO_UPDATE_RUNNER) {
      const last = Date.parse(auto.running.lastStepAt ?? auto.running.startedAt);
      if (!auto.running.runner || now.getTime() - last > WATCHDOG_MS) {
        await kickRunner(env);
        return { action: 'kicked' };
      }
      return { action: 'running' };
    }
    // Without the runner (an installer uploaded before it, or the
    // bootstrapper's): one step per tick, until its own update brings it.
    return continueUpdate(env, state, auto, t, now, 'tick');
  }

  if (auto.paused || auto.postponedUntil || !canRunUnattended(state)) return { action: 'none' };
  const tz = timeZoneOf(state);
  if (!inWindow(now, tz)) return { action: 'none' };
  const night = nightOf(now, tz);
  // A failed update is tried again the next night - once.
  if (auto.failure && auto.failure.night === night) return { action: 'none' };

  let target: ReleaseIndexEntry | undefined;
  try {
    target = pickRelease(installable(await releaseIndexFor(env.RELEASES_INDEX_URL, 'stable')), state.installed.version, now).target;
  } catch (err) {
    console.warn('arcanum-installer: releases.json unreadable', (err as Error).message);
    return { action: 'none' };
  }
  if (!target) return { action: 'none' };
  if (manualUpdateActive(state, now)) return { action: 'locked' };

  const quiet = await quietCheck(env, state, now);
  if (!quiet.ok) return recordBlocked(env, state, auto, night, quiet.reason, t);

  try {
    await selectRelease(env, state, target, ownScript(state), t);
  } catch (err) {
    console.warn('arcanum-installer: release not readable', target.version, (err as Error).message);
    return { action: 'none' };
  }
  auto.running = { version: target.version, from: state.installed.version, startedAt: now.toISOString(), night, retries: 0, notesUrl: target.notes_url };
  delete auto.blocked;
  state.autoUpdate = auto;
  await saveState(env, state);
  if (hasRunner(env)) await kickRunner(env);
  return { action: 'started', detail: target.version };
}

// Due, but not quiet: once per night counted; after 7 nights in a row, one mail.
async function recordBlocked(env: Env, state: InstallerState, auto: AutoUpdateState, night: string, reason: 'shift' | 'activity' | 'unknown', t: Messages): Promise<TickResult> {
  const b = auto.blocked;
  if (b?.last === night) return { action: 'busy', detail: reason };
  const consecutive = !!b && b.last === previousNight(night);
  const blocked = { first: consecutive ? b!.first : night, last: night, nights: consecutive ? b!.nights + 1 : 1, mailed: consecutive ? b!.mailed : false };
  auto.blocked = blocked;
  state.autoUpdate = auto;
  const mail = blocked.nights >= BLOCKED_NIGHTS_MAIL && !blocked.mailed;
  if (mail) blocked.mailed = true;
  await saveState(env, state);
  if (mail) {
    const why = reason === 'shift' ? t.auto.reasonShift : reason === 'activity' ? t.auto.reasonActivity : t.auto.reasonUnknown;
    await mailOwners(env, state, t.auto.mailBlockedSubject, t.auto.mailBlockedText(blocked.nights, blocked.first, why, installerLink(state)));
  }
  return { action: 'busy', detail: reason };
}

// One step of the update under way - whatever the time (an interrupted
// update is worse than a late one).
async function continueUpdate(env: Env, state: InstallerState, auto: AutoUpdateState, t: Messages, now: Date, by: 'runner' | 'tick'): Promise<TickResult> {
  const running = auto.running!;
  if (state.installed?.version === running.version) return finish(env, state, auto, t, now);
  // Someone chose another version by hand meanwhile: theirs goes on, this one stops.
  if (state.release?.version !== running.version) {
    delete auto.running;
    state.autoUpdate = auto;
    await saveState(env, state);
    return { action: 'none', detail: 'manual' };
  }
  const step = nextStep(state, t);
  if (!step) return fail(env, state, auto, t, now, '-', t.auto.notFinished);
  if (!canRunUnattended(state)) return fail(env, state, auto, t, now, step.title, t.auto.tokenGone);
  // Self-hosted, after its own update: the new installer (another process)
  // goes on - this one stops. It never came up: the update fails.
  if (env.AUTO_UPDATE_LOCAL && state.release.blueprint.installer && state.steps['installer:self']?.status === 'done' && env.INSTALLER_RELEASE !== running.version) {
    if (now.getTime() - Date.parse(state.steps['installer:self'].at) > HANDOVER_MS) return fail(env, state, auto, t, now, t.steps.selfUpdate, t.auto.newInstallerMissing);
    return { action: 'handover' };
  }

  auto.lock = new Date(now.getTime() + LOCK_MS).toISOString();
  auto.lockBy = by;
  state.autoUpdate = auto;
  await saveState(env, state);
  const cf = selfHosted(state) ? (null as unknown as Cloudflare) : new Cloudflare(await unsealValue(env, state, state.cloudflare!.token!), env.CLOUDFLARE_API_BASE);
  const outcome = await driveStep(step.id, { env, state, cf, t, installerScript: ownScript(state) });
  delete auto.lock;
  delete auto.lockBy;
  running.lastStepAt = new Date().toISOString();
  if (by === 'runner') running.runner = true;

  if (outcome.status === 'failed') return fail(env, state, auto, t, now, step.title, outcome.detail ?? '');
  // Compose mode: compose.yaml written, the owner's host applies it (its
  // timer). Not a failure, however long: the page and, after a day, a mail say what to do.
  if (outcome.status === 'retry' && step.id === 'compose:apply') {
    const since = composeWaitingSince(state);
    const mail = !!since && now.getTime() - Date.parse(since) > COMPOSE_MAIL_MS && !running.composeMailed;
    if (mail) running.composeMailed = true;
    await saveState(env, state);
    if (mail) {
      const lines = composeTimerLines(env.COMPOSE_COMMAND || DEFAULT_COMPOSE_COMMAND, env.COMPOSE_HOST_DIR ?? null);
      await mailOwners(env, state, t.auto.mailComposeSubject(running.version), t.auto.mailComposeText(running.version, lines.cron, installerLink(state)));
    }
    return { action: 'waiting', detail: step.id };
  }
  if (outcome.status === 'retry') {
    running.retries++;
    if (running.retries > (env.AUTO_UPDATE_LOCAL ? MAX_LOCAL_RETRIES : MAX_RETRIES)) return fail(env, state, auto, t, now, step.title, outcome.detail ?? '');
    await saveState(env, state);
    return { action: 'retry', detail: step.id };
  }
  running.retries = 0;
  if (state.installed?.version === running.version) return finish(env, state, auto, t, now);
  await saveState(env, state);
  return { action: 'step', detail: step.id };
}

async function finish(env: Env, state: InstallerState, auto: AutoUpdateState, t: Messages, now: Date): Promise<TickResult> {
  const { version, notesUrl } = auto.running!;
  delete auto.running;
  delete auto.failure;
  delete auto.lock;
  delete auto.lockBy;
  auto.last = { version, at: now.toISOString(), ok: true };
  state.autoUpdate = auto;
  await saveState(env, state);
  if (auto.updatedMail !== false) {
    await mailOwners(env, state, t.auto.mailUpdatedSubject(version), t.auto.mailUpdatedText(version, notesUrl ?? '', publicUrl(state) ?? ''));
  }
  return { action: 'done', detail: version };
}

// Stop, keep the steps (the next try resumes where this one stopped), tell
// the owner. The second failure of the same version pauses until someone acts.
async function fail(env: Env, state: InstallerState, auto: AutoUpdateState, t: Messages, now: Date, step: string, detail: string): Promise<TickResult> {
  const running = auto.running!;
  const count = (auto.failure?.version === running.version ? auto.failure.count : 0) + 1;
  auto.failure = { version: running.version, count, night: running.night, step, detail, at: now.toISOString() };
  auto.last = { version: running.version, at: now.toISOString(), ok: false, step, detail };
  if (count >= 2) auto.paused = true;
  delete auto.running;
  delete auto.lock;
  delete auto.lockBy;
  state.autoUpdate = auto;
  await saveState(env, state);
  const text = count >= 2 ? t.auto.mailPausedText(running.version, step, detail, installerLink(state)) : t.auto.mailFailedText(running.version, step, detail, installerLink(state));
  await mailOwners(env, state, t.auto.mailFailedSubject(running.version), text);
  return { action: 'failed', detail: `${step}: ${detail}` };
}

// The runner: one Durable Object for the installation (auto-update-runner.ts).
const runnerOf = (env: Env) => env.AUTO_UPDATE_RUNNER!.get(env.AUTO_UPDATE_RUNNER!.idFromName('auto-update'));

// Wakes the runner: it runs the next step right away (unless it's already due to).
export async function kickRunner(env: Env): Promise<void> {
  if (env.AUTO_UPDATE_LOCAL) return env.AUTO_UPDATE_LOCAL.kick();
  const res = await runnerOf(env).fetch('https://auto-update-runner/kick', { method: 'POST' });
  if (!res.ok) throw new Error(`auto-update runner: HTTP ${res.status}`);
}

// One step of the update under way, from the runner's alarm. When to run
// again: right away after a step, a little later after a "retry" or while
// someone else holds the lock, never (null) when there's nothing (more) to do.
export async function runnerStep(env: Env, now = new Date()): Promise<{ result: TickResult; next: number | null }> {
  const state = await loadState(env);
  const auto = state.autoUpdate;
  if (!auto?.running || !state.installed || !drivable(env, state)) return { result: { action: 'none' }, next: null };
  // Held by a tick, or by a step on the page: wait. Held by the runner
  // itself: an invocation that was cut off (a deploy) - go on.
  if (auto.lock && Date.parse(auto.lock) > now.getTime() && auto.lockBy !== 'runner') return { result: { action: 'locked' }, next: RUNNER_RETRY_MS };
  const result = await continueUpdate(env, state, auto, textsOf(state), now, 'runner');
  return { result, next: result.action === 'step' ? 0 : result.action === 'retry' ? RUNNER_RETRY_MS : null };
}
