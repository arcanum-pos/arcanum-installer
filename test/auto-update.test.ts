// Automatic updates (auto-update.ts): the cron's tick against the fake
// Cloudflare API and releases, with a fake clock (the tick's `now`), a fake
// backend (/internal/activity) and a fake mailer behind service bindings.
import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newSessionCookie } from '../src/auth';
import { autoUpdateStatus, autoUpdateTick } from '../src/auto-update';
import { AUTO_UPDATE_CRON, inWindow, localTime, nextWindow, nightOf, pickRelease, previousNight } from '../src/auto-update-rules';
import { INSTALLER_KEY_SECRET, loadState, saveState, sealValue, unsealValue, type InstallerState } from '../src/state';
import type { Env } from '../src/env';
import { installFakes, NEXT_VERSION, SELF_UPDATE_VERSION, TOKEN, type Fakes } from './fakes';

let fakes: Fakes;
let cookie = '';
const BXL = 'Europe/Brussels';
const DAY = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  for (const key of (await env.INSTALLER_STATE.list()).keys) await env.INSTALLER_STATE.delete(key.name);
  fakes = await installFakes();
  cookie = '';
});
afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, body?: unknown) {
  const res = await SELF.fetch(`https://installer.test${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// Installed (0.1.1) through the page, with the installer's own Worker on the account.
async function install(opts: { remember?: boolean; mail?: boolean } = {}) {
  cookie = (await newSessionCookie(env as never)).cookie.split(';')[0];
  fakes.cf.kv.set('kv-installer', 'arcanum-installer-INSTALLER_STATE');
  fakes.cf.scripts.set('arcanum-installer', { metadata: { bindings: [{ type: 'kv_namespace', name: 'INSTALLER_STATE', namespace_id: 'kv-installer' }] }, modules: {}, order: 0 });
  expect((await call('POST', '/api/cloudflare', { token: TOKEN, remember: opts.remember ?? true })).status).toBe(200);
  expect((await call('POST', '/api/login-provider', { issuer: 'https://login.test/', clientId: 'arcanum-client', clientSecret: 'idp-client-secret-value-xyz' })).status).toBe(200);
  expect((await call('POST', '/api/admins', { emails: 'bert@scouts.test, *@leiding.test, kassa@scouts.test' })).status).toBe(200);
  expect((await call('POST', '/api/release', { version: '0.1.1' })).status).toBe(200);
  const status = (await call('GET', '/api/status')).body;
  for (const step of status.steps) {
    const r = await call('POST', '/api/step', { id: step.id });
    expect(r.body.status, `${step.id}: ${r.body.detail}`).toBe('done');
  }
  if (opts.mail !== false) {
    expect((await call('POST', '/api/mail', { provider: 'smtp', host: 'smtp.test', port: 587, username: 'u', password: 'p', fromAddress: 'kassa@scouts.test' })).status).toBe(200);
  }
}

// The Worker's env for the tick: KV writes counted, the backend and mailer faked.
interface Harness {
  env: Env;
  writes: () => number;
  activity: { openShifts: number; lastActivityAt: string | null } | 'missing' | 404;
  activityCalls: { key: string | null }[];
  mails: { to: string[]; subject: string; text: string; provider: any; auth: string | null }[];
}
function harness(opts: { backend?: boolean; mailer?: boolean } = {}): Harness {
  let puts = 0;
  const kv = env.INSTALLER_STATE;
  const counting = {
    get: (...a: unknown[]) => (kv.get as (...x: unknown[]) => unknown)(...a),
    put: (...a: unknown[]) => {
      puts++;
      return (kv.put as (...x: unknown[]) => unknown)(...a);
    },
    delete: (k: string) => kv.delete(k),
    list: () => kv.list(),
  } as unknown as KVNamespace;
  const h: Harness = { env: null as unknown as Env, writes: () => puts, activity: { openShifts: 0, lastActivityAt: null }, activityCalls: [], mails: [] };
  const backend = {
    fetch: async (url: string, init?: RequestInit) => {
      const req = new Request(url, init);
      expect(new URL(req.url).pathname).toBe('/internal/activity');
      h.activityCalls.push({ key: req.headers.get('X-Installer-Key') });
      if (h.activity === 404) return new Response('Not found', { status: 404 });
      return Response.json(h.activity);
    },
  } as unknown as Fetcher;
  const mailer = {
    fetch: async (url: string, init?: RequestInit) => {
      const req = new Request(url, init);
      const body = (await req.json()) as any;
      h.mails.push({ to: body.message.to, subject: body.message.subject, text: body.message.text, provider: body.provider, auth: req.headers.get('Authorization') });
      return Response.json({ ok: true });
    },
  } as unknown as Fetcher;
  h.env = { ...(env as unknown as Env), INSTALLER_STATE: counting, ...(opts.backend === false ? {} : { ARCANUM_BACKEND_SERVICE: backend }), ...(opts.mailer === false ? {} : { ARCANUM_MAILER_SERVICE: mailer }) };
  return h;
}

// A moment inside the quiet hours `days` from now (Brussels).
const night = (days = 0) => new Date(nextWindow(new Date(Date.now() + days * DAY), BXL).getTime() + 15 * 60 * 1000);
// Outside them, the same day.
const daytime = (days = 0) => new Date(night(days).getTime() + 8 * 60 * 60 * 1000);

async function patchState(change: (s: InstallerState) => void) {
  const s = await loadState(env as never);
  change(s);
  await saveState(env as never, s);
}

// The shared installer key, as a backend of a release with the quiet check has it.
async function withQuietCheckKey() {
  const s = await loadState(env as never);
  const secrets = JSON.parse(await unsealValue(env as never, s, s.secrets!));
  secrets[INSTALLER_KEY_SECRET] = 'k'.repeat(64);
  s.secrets = await sealValue(env as never, s, JSON.stringify(secrets));
  await saveState(env as never, s);
}

// Ticks a minute apart until the update is done (or stops).
async function tickUntilEnd(h: Harness, from: Date, max = 80) {
  const actions: string[] = [];
  let now = from;
  for (let i = 0; i < max; i++) {
    const r = await autoUpdateTick(h.env, now);
    actions.push(r.action);
    if (r.action === 'done' || r.action === 'failed' || r.action === 'none' || r.action === 'busy') break;
    now = new Date(now.getTime() + 60 * 1000);
  }
  return actions;
}

describe('the rules', () => {
  it('quiet hours are 03:00-06:00 in the time zone, also across daylight saving time', () => {
    // Winter (UTC+1).
    expect(inWindow(new Date('2026-12-23T01:59:00Z'), BXL)).toBe(false);
    expect(inWindow(new Date('2026-12-23T02:00:00Z'), BXL)).toBe(true);
    expect(inWindow(new Date('2026-12-23T04:59:00Z'), BXL)).toBe(true);
    expect(inWindow(new Date('2026-12-23T05:00:00Z'), BXL)).toBe(false);
    // Summer (UTC+2).
    expect(inWindow(new Date('2026-07-01T00:59:00Z'), BXL)).toBe(false);
    expect(inWindow(new Date('2026-07-01T01:00:00Z'), BXL)).toBe(true);
    expect(inWindow(new Date('2026-07-01T04:00:00Z'), BXL)).toBe(false);
    // The spring change (02:00 → 03:00): 01:00Z is 03:00 CEST, right after it.
    expect(inWindow(new Date('2027-03-28T00:59:00Z'), BXL)).toBe(false);
    expect(localTime(new Date('2027-03-28T01:00:00Z'), BXL)).toMatchObject({ hour: 3, minute: 0 });
    expect(inWindow(new Date('2027-03-28T01:00:00Z'), BXL)).toBe(true);
    // The autumn change (03:00 → 02:00): 01:00Z is 02:00 CET again, 02:00Z is 03:00.
    expect(inWindow(new Date('2026-10-25T01:30:00Z'), BXL)).toBe(false);
    expect(inWindow(new Date('2026-10-25T02:00:00Z'), BXL)).toBe(true);
    // Another time zone.
    expect(inWindow(new Date('2026-12-23T08:00:00Z'), 'America/New_York')).toBe(true);
    expect(inWindow(new Date('2026-12-23T02:00:00Z'), 'America/New_York')).toBe(false);
    expect(nightOf(new Date('2026-12-23T02:00:00Z'), BXL)).toBe('2026-12-23');
    expect(previousNight('2027-03-01')).toBe('2027-02-28');
    expect(nextWindow(new Date('2026-12-23T12:10:00Z'), BXL).toISOString()).toBe('2026-12-24T02:00:00.000Z');
  });

  it('a release waits 3 days after released_at, unless urgent; the newest that may goes', () => {
    const now = new Date('2026-12-23T02:00:00Z');
    const entry = (version: string, released: string, urgent?: boolean) => ({ version, tag: `v${version}`, prerelease: true, released_at: released, format_version: 1, manifest_url: '', notes_url: '', ...(urgent ? { urgent } : {}) });
    const old = entry('0.1.2', '2026-12-19T12:00:00Z');
    const fresh = entry('0.1.3', '2026-12-22T12:00:00Z');
    expect(pickRelease([fresh, old], '0.1.1', now).target?.version).toBe('0.1.2');
    expect(pickRelease([fresh, old], '0.1.1', now).newest?.entry.version).toBe('0.1.3');
    expect(pickRelease([fresh], '0.1.1', now).target).toBeUndefined();
    expect(pickRelease([entry('0.1.3', '2026-12-22T12:00:00Z', true)], '0.1.1', now).target?.version).toBe('0.1.3');
    expect(pickRelease([old], '0.1.2', now).target).toBeUndefined();
    // Exactly three days.
    expect(pickRelease([entry('0.1.2', '2026-12-20T02:00:00Z')], '0.1.1', now).target?.version).toBe('0.1.2');
    expect(pickRelease([entry('0.1.2', '2026-12-20T02:00:01Z')], '0.1.1', now).target).toBeUndefined();
  });
});

describe('the cron', () => {
  it('sets its own schedule at the end of an install', async () => {
    await install();
    expect(fakes.cf.schedules.get('arcanum-installer')).toEqual([AUTO_UPDATE_CRON]);
    expect((await loadState(env as never)).installerScript).toBe('arcanum-installer');
  });

  it('a refused schedule is not silent: the status says the installation does not update itself', async () => {
    fakes.cf.refuseSchedules = true;
    await install();
    const refused = autoUpdateStatus(await loadState(env as never));
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe('schedule');
    expect(refused.scheduleError).toMatch(/cron triggers/);
    // Once Cloudflare accepts it (a slot freed, another install or update), the warning goes.
    fakes.cf.refuseSchedules = false;
    expect((await call('POST', '/api/step', { id: 'verify' })).body.status).toBe('done');
    const fixed = autoUpdateStatus(await loadState(env as never));
    expect(fixed.reason).toBeUndefined();
    expect(fixed.scheduleError).toBeUndefined();
  });

  it('a tick with nothing to do writes nothing', async () => {
    await install();
    const h = harness();
    // Up to date, in the window.
    expect((await autoUpdateTick(h.env, night())).action).toBe('none');
    fakes.releases.offerUpdate = true;
    // A release due, outside the window: not even releases.json is read.
    const reads = fakes.releases.indexCacheModes.length;
    expect((await autoUpdateTick(h.env, daytime())).action).toBe('none');
    expect(fakes.releases.indexCacheModes.length).toBe(reads);
    // Not 3 days old yet.
    fakes.releases.releasedAt[NEXT_VERSION] = new Date(night().getTime() - DAY).toISOString();
    expect((await autoUpdateTick(h.env, night())).action).toBe('none');
    expect(h.writes()).toBe(0);
    expect(h.activityCalls).toHaveLength(0);
  });

  it('installs a due release in the window: one step per tick, through to the end, then mails', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    const h = harness();
    const before = fakes.cf.uploads;
    const first = await autoUpdateTick(h.env, night());
    expect(first).toEqual({ action: 'started', detail: NEXT_VERSION });
    expect(fakes.cf.uploads).toBe(before); // starting runs no step yet
    const s = await loadState(env as never);
    expect(s.release!.version).toBe(NEXT_VERSION);
    expect(Object.keys(s.steps)).toHaveLength(0);
    // Each tick: exactly one more step done.
    let done = 0;
    let now = night();
    for (let i = 0; i < 80; i++) {
      now = new Date(now.getTime() + 60 * 1000);
      const r = await autoUpdateTick(h.env, now);
      const steps = Object.values((await loadState(env as never)).steps).filter((x) => x.status === 'done').length;
      expect(steps).toBe(done + 1);
      done = steps;
      if (r.action === 'done') break;
      expect(r.action).toBe('step');
    }
    const after = await loadState(env as never);
    expect(after.installed!.version).toBe(NEXT_VERSION);
    expect(after.autoUpdate!.running).toBeUndefined();
    expect(after.autoUpdate!.last).toMatchObject({ version: NEXT_VERSION, ok: true });
    // The update ran past the window? It doesn't matter - but here it's still night.
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0].subject).toBe(`Arcanum is bijgewerkt naar ${NEXT_VERSION}`);
    expect(h.mails[0].text).toContain(`https://releases.test/tag/v${NEXT_VERSION}`);
    // The owner and the admins (not the *@domain entry), with the installation's mail account and the mailer's key.
    expect(h.mails[0].to).toEqual(['bert@scouts.test', 'kassa@scouts.test']);
    expect(h.mails[0].provider).toMatchObject({ type: 'smtp', host: 'smtp.test', fromAddress: 'kassa@scouts.test' });
    const mailerKey = fakes.cf.scripts.get('arcanum-mailer')!.metadata.bindings.find((b: any) => b.name === 'MAILER_INTERNAL_KEY').text;
    expect(h.mails[0].auth).toBe(`Bearer ${mailerKey}`);
    // The quiet check carried the shared installer key - the one the backend got.
    const backendKey = fakes.cf.scripts.get('arcanum-backend')!.metadata.bindings.find((b: any) => b.name === 'INSTALLER_INTERNAL_KEY');
    expect(backendKey.type).toBe('secret_text');
    expect(backendKey.text).toMatch(/^[0-9a-f]{64}$/);
    // The bff (linked to the installer by this update, as before) shares that one key.
    expect(fakes.cf.scripts.get('arcanum-bff')!.metadata.bindings.find((b: any) => b.name === 'INSTALLER_INTERNAL_KEY').text).toBe(backendKey.text);
    // Nothing left: the next ticks write nothing.
    const writes = h.writes();
    expect((await autoUpdateTick(h.env, new Date(now.getTime() + 60 * 1000))).action).toBe('none');
    expect(h.writes()).toBe(writes);
  });

  it('the quiet check uses the key the backend has, once it has one', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    const h = harness();
    await tickUntilEnd(h, night());
    // Next release: the quiet check now asks the backend with its key.
    fakes.releases.offerSelfUpdate = true;
    h.activityCalls.length = 0;
    expect((await autoUpdateTick(h.env, night(1))).action).toBe('started');
    const backendKey = fakes.cf.scripts.get('arcanum-backend')!.metadata.bindings.find((b: any) => b.name === 'INSTALLER_INTERNAL_KEY').text;
    expect(h.activityCalls).toEqual([{ key: backendKey }]);
  });

  it('the urgent flag skips the wait, never the window', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    fakes.releases.releasedAt[NEXT_VERSION] = new Date(night().getTime() - 60 * 60 * 1000).toISOString();
    const h = harness();
    expect((await autoUpdateTick(h.env, night())).action).toBe('none');
    fakes.releases.urgent.add(NEXT_VERSION);
    expect((await autoUpdateTick(h.env, daytime())).action).toBe('none');
    expect((await autoUpdateTick(h.env, night())).action).toBe('started');
  });

  it('waits while a shift is open or there was activity in the last hour', async () => {
    await install();
    await withQuietCheckKey();
    fakes.releases.offerUpdate = true;
    const h = harness();
    h.activity = { openShifts: 1, lastActivityAt: null };
    expect(await autoUpdateTick(h.env, night())).toEqual({ action: 'busy', detail: 'shift' });
    const now = night();
    h.activity = { openShifts: 0, lastActivityAt: new Date(now.getTime() - 10 * 60 * 1000).toISOString() };
    const writes = h.writes();
    expect(await autoUpdateTick(h.env, now)).toEqual({ action: 'busy', detail: 'activity' });
    expect(h.writes()).toBe(writes); // counted once per night only
    h.activity = { openShifts: 0, lastActivityAt: new Date(now.getTime() - 61 * 60 * 1000).toISOString() };
    expect((await autoUpdateTick(h.env, now)).action).toBe('started');
    expect((await loadState(env as never)).autoUpdate!.blocked).toBeUndefined();
  });

  it('falls back to the window only without the binding, or with an older backend (404)', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    const without = harness({ backend: false });
    expect((await autoUpdateTick(without.env, night())).action).toBe('started');

    for (const key of (await env.INSTALLER_STATE.list()).keys) await env.INSTALLER_STATE.delete(key.name);
    fakes = await installFakes();
    await install();
    await withQuietCheckKey();
    fakes.releases.offerUpdate = true;
    const old = harness();
    old.activity = 404;
    expect((await autoUpdateTick(old.env, night())).action).toBe('started');
    expect(old.activityCalls).toEqual([{ key: 'k'.repeat(64) }]);
  });

  it('a lock keeps a second tick out while a step runs', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    const h = harness();
    const now = night();
    expect((await autoUpdateTick(h.env, now)).action).toBe('started');
    await patchState((s) => (s.autoUpdate!.lock = new Date(now.getTime() + 3 * 60 * 1000).toISOString()));
    const writes = h.writes();
    const uploads = fakes.cf.uploads;
    expect((await autoUpdateTick(h.env, new Date(now.getTime() + 60 * 1000))).action).toBe('locked');
    expect(h.writes()).toBe(writes);
    expect(fakes.cf.uploads).toBe(uploads);
    // An expired lock (a tick that died) doesn't block for ever.
    expect((await autoUpdateTick(h.env, new Date(now.getTime() + 6 * 60 * 1000))).action).toBe('step');
  });

  it('does not start over a manual update under way', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    // "Nu bijwerken" on the page: the release chosen, a step done a minute ago.
    expect((await call('POST', '/api/release', { version: NEXT_VERSION })).status).toBe(200);
    expect((await call('POST', '/api/step', { id: 'secrets' })).body.status).toBe('done');
    await patchState((s) => (s.steps.secrets.at = new Date(night().getTime() - 60 * 1000).toISOString()));
    const h = harness();
    expect((await autoUpdateTick(h.env, night())).action).toBe('locked');
    // Left alone since: the cron takes it over (the same version: the steps done stay).
    expect((await autoUpdateTick(h.env, night(1))).action).toBe('started');
    expect((await loadState(env as never)).steps.secrets.status).toBe('done');
  });

  it('a failure stops and mails; the next night retries once; a second failure pauses until someone acts', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    const h = harness();
    const backendUpload = /^PUT \/accounts\/[^/]+\/workers\/scripts\/arcanum-backend$/;
    fakes.cf.failOnce(backendUpload, 'Simulated outage');
    let actions = await tickUntilEnd(h, night());
    expect(actions.at(-1)).toBe('failed');
    let s = await loadState(env as never);
    expect(s.autoUpdate!.failure).toMatchObject({ version: NEXT_VERSION, count: 1, step: 'arcanum-backend installeren' });
    expect(s.steps['worker:arcanum-backend'].status).toBe('failed');
    expect(h.mails.map((m) => m.subject)).toEqual([`Bijwerken naar Arcanum ${NEXT_VERSION} is mislukt`]);
    expect(h.mails[0].text).toContain('Simulated outage');
    expect(h.mails[0].text).toContain('volgende nacht nog één keer');
    expect((await call('GET', '/api/auto-update')).body).toMatchObject({ ok: false, reason: 'failed' });
    // The same night: no new try.
    const writes = h.writes();
    expect((await autoUpdateTick(h.env, new Date(night().getTime() + 30 * 60 * 1000))).action).toBe('none');
    expect(h.writes()).toBe(writes);
    // The next night: once more, from where it stopped - and it fails again.
    fakes.cf.failOnce(backendUpload, 'Simulated outage');
    actions = await tickUntilEnd(h, night(1));
    expect(actions[0]).toBe('started');
    expect(actions.at(-1)).toBe('failed');
    s = await loadState(env as never);
    expect(s.autoUpdate).toMatchObject({ paused: true, failure: { count: 2 } });
    expect(h.mails).toHaveLength(2);
    expect(h.mails[1].text).toContain('op pauze');
    expect((await call('GET', '/api/auto-update')).body).toMatchObject({ ok: false, reason: 'paused' });
    // Paused: nothing the nights after.
    expect((await autoUpdateTick(h.env, night(2))).action).toBe('none');
    // Someone tries again on the page: it runs through.
    expect((await call('POST', '/api/auto-update', { resume: true })).body).toMatchObject({ ok: true });
    actions = await tickUntilEnd(h, night(3));
    expect(actions.at(-1)).toBe('done');
    expect((await loadState(env as never)).installed!.version).toBe(NEXT_VERSION);
  });

  it('postpones up to 14 days, then resumes by itself with a mail', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    const h = harness();
    const r = await call('POST', '/api/auto-update', { postponeDays: 30 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: false, reason: 'postponed' });
    const until = Date.parse(r.body.postponedUntil);
    expect(until - Date.now()).toBeGreaterThan(14 * DAY - 60 * 1000);
    expect(until - Date.now()).toBeLessThanOrEqual(14 * DAY);
    expect((await call('POST', '/api/auto-update', { postponeDays: -1 })).status).toBe(400);
    expect((await autoUpdateTick(h.env, night(3))).action).toBe('none');
    expect(h.writes()).toBe(0);
    // The postponement over: one tick resumes (and mails), the next night updates.
    expect((await autoUpdateTick(h.env, new Date(until + 60 * 1000))).action).toBe('resumed');
    expect(h.mails.map((m) => m.subject)).toEqual(['Arcanum werkt zichzelf weer bij']);
    expect((await autoUpdateTick(h.env, night(15))).action).toBe('started');
    // Cancelling by hand: no mail.
    expect((await call('POST', '/api/auto-update', { postponeDays: 3 })).body.postponedUntil).toBeTruthy();
    expect((await call('POST', '/api/auto-update', { postponeDays: 0 })).body.postponedUntil).toBeUndefined();
  });

  it('mails the owner once after 7 nights in a row without a quiet window', async () => {
    await install();
    await withQuietCheckKey();
    fakes.releases.offerUpdate = true;
    const h = harness();
    h.activity = { openShifts: 2, lastActivityAt: null };
    for (let n = 0; n < 9; n++) {
      expect((await autoUpdateTick(h.env, night(n))).action).toBe('busy');
      expect(h.mails).toHaveLength(n >= 6 ? 1 : 0);
    }
    expect(h.mails[0].subject).toBe('Arcanum kan zichzelf niet bijwerken');
    expect(h.mails[0].text).toContain('er staat een shift open');
    expect((await call('GET', '/api/auto-update')).body.blockedNights.nights).toBe(9);
    // A night skipped starts a new streak.
    expect((await autoUpdateTick(h.env, night(11))).action).toBe('busy');
    expect((await loadState(env as never)).autoUpdate!.blocked).toMatchObject({ nights: 1, mailed: false });
  });

  it('the "updated" mail can be switched off; without mail set up nothing is sent', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    expect((await call('POST', '/api/auto-update', { updatedMail: false })).body.updatedMail).toBe(false);
    const h = harness();
    expect((await tickUntilEnd(h, night())).at(-1)).toBe('done');
    expect(h.mails).toHaveLength(0);
    expect((await call('POST', '/api/auto-update', { updatedMail: 'nee' })).status).toBe(400);
  });

  it('without mail set up, the page says so and nothing is sent', async () => {
    await install({ mail: false });
    fakes.releases.offerUpdate = true;
    const h = harness();
    expect((await tickUntilEnd(h, night())).at(-1)).toBe('done');
    expect(h.mails).toHaveLength(0);
    expect((await call('GET', '/api/auto-update')).body).toMatchObject({ ok: true, mailConfigured: false, lastUpdate: { version: NEXT_VERSION, ok: true } });
  });

  it('a token that is not remembered: no update, and the API says why', async () => {
    await install({ remember: false });
    fakes.releases.offerUpdate = true;
    const h = harness();
    expect((await autoUpdateTick(h.env, night())).action).toBe('none');
    expect(h.writes()).toBe(0);
    expect((await call('GET', '/api/auto-update')).body).toMatchObject({ ok: false, reason: 'token' });
    expect((await call('GET', '/api/status')).body.autoUpdate).toMatchObject({ ok: false, reason: 'token' });
  });

  it('leaves dev-channel and self-hosted installations alone', async () => {
    await install();
    fakes.releases.offerUpdate = true;
    const h = harness();
    await patchState((s) => (s.instance = { kind: 'single', channel: 'dev' }));
    expect((await autoUpdateTick(h.env, night())).action).toBe('none');
    expect((await call('GET', '/api/auto-update')).body).toMatchObject({ ok: false, reason: 'channel' });
    await patchState((s) => {
      delete s.instance;
      s.kubernetes = { namespace: 'arcanum' };
    });
    const writes = h.writes();
    expect((await autoUpdateTick(h.env, night())).action).toBe('none');
    expect(h.writes()).toBe(writes);
    expect((await call('GET', '/api/auto-update')).body).toMatchObject({ ok: false, reason: 'selfHosted' });
  });

  it("updates itself first: service bindings to the backend and mailer, and its schedule", async () => {
    await install();
    fakes.releases.offerSelfUpdate = true;
    fakes.cf.schedules.clear();
    const h = harness();
    expect((await autoUpdateTick(h.env, night())).detail).toBe(SELF_UPDATE_VERSION);
    expect((await autoUpdateTick(h.env, new Date(night().getTime() + 60 * 1000))).detail).toBe('installer:self');
    const installer = fakes.cf.scripts.get('arcanum-installer')!;
    expect(installer.metadata.bindings).toEqual(
      expect.arrayContaining([
        { type: 'service', name: 'ARCANUM_BACKEND_SERVICE', service: 'arcanum-backend' },
        { type: 'service', name: 'ARCANUM_MAILER_SERVICE', service: 'arcanum-mailer' },
        { type: 'kv_namespace', name: 'INSTALLER_STATE', namespace_id: 'kv-installer' },
      ])
    );
    expect(fakes.cf.schedules.get('arcanum-installer')).toEqual([AUTO_UPDATE_CRON]);
    // The old installer waits for the new one; the new one goes on.
    expect((await autoUpdateTick(h.env, new Date(night().getTime() + 2 * 60 * 1000))).action).toBe('retry');
    const next = { ...h, env: { ...h.env, INSTALLER_RELEASE: SELF_UPDATE_VERSION } };
    expect((await tickUntilEnd(next, new Date(night().getTime() + 3 * 60 * 1000))).at(-1)).toBe('done');
    expect((await loadState(env as never)).installed!.version).toBe(SELF_UPDATE_VERSION);
  });

  it('the settings: time zone checked, saved; the status for the console', async () => {
    await install();
    expect((await call('POST', '/api/auto-update', { timeZone: 'Mars/Olympus' })).status).toBe(400);
    const r = await call('POST', '/api/auto-update', { timeZone: 'America/New_York' });
    expect(r.body).toMatchObject({ ok: true, timeZone: 'America/New_York', window: { start: '03:00', end: '06:00' }, updatedMail: true, pending: null });
    fakes.releases.offerUpdate = true;
    const info = (await call('GET', '/api/auto-update')).body;
    expect(info.pending).toMatchObject({ version: NEXT_VERSION, urgent: false });
    expect(Date.parse(info.nextWindow)).toBeGreaterThan(0);
    // In New York's night, not Brussels'.
    const h = harness();
    expect((await autoUpdateTick(h.env, new Date('2027-01-05T08:30:00Z'))).action).toBe('started');
  });

  it('the page has the section in every language', async () => {
    for (const [lang, title] of [['nl', 'Automatisch bijwerken'], ['fr', 'Mise à jour automatique'], ['en', 'Automatic updates']]) {
      const html = await (await SELF.fetch(`https://installer.test/?lang=${lang}`)).text();
      expect(html).toContain(`<section id="s-auto" class="card hidden">\n      <h2>${title}</h2>`);
      expect(html).toContain("api('api/auto-update'");
    }
  });
});
