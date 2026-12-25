// Automatic updates self-hosted (auto-update-local.ts): the Node installer's
// own timer drives the same tick as Cloudflare's cron, and runs an update's
// steps back to back in-process. Kubernetes (test/fake-kube.ts) and Docker
// (test/fake-docker.ts) fully automatic, the new installer process picking
// the update up after its own update; the quiet check and the mails over
// the network; compose: the file written in a quiet window, applied by the
// owner's host (its timer).
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import worker from '../src/index';
import { newSessionCookie } from '../src/auth';
import { autoUpdateStatus, composeTimerLines } from '../src/auto-update';
import { startAutoUpdates } from '../src/auto-update-local';
import { nextWindow } from '../src/auto-update-rules';
import { MESSAGES } from '../src/i18n';
import { page } from '../src/ui';
import { loadState, saveState, type InstallerState } from '../src/state';
import type { Env } from '../src/env';
import { FakeKubeApi } from './fake-kube';
import { FakeDockerEngine } from './fake-docker';
import { installFakes, NEXT_VERSION, SELF_UPDATE_VERSION, type Fakes } from './fakes';

const BXL = 'Europe/Brussels';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const night = (days = 0) => new Date(nextWindow(new Date(Date.now() + days * DAY), BXL).getTime() + 15 * 60 * 1000);
const daytime = (days = 0) => new Date(night(days).getTime() + 8 * HOUR);
const fast = () => new Promise<void>((r) => setTimeout(r, 2));

let fakes: Fakes;
let cookie = '';
// The installation's network: what the installer asked of whom.
let net: {
  activity: { openShifts: number; lastActivityAt: string | null } | 404;
  activityKeys: (string | null)[];
  mails: { to: string[]; subject: string; text: string; auth: string | null }[];
  // A container that answers (null: all do).
  up: (host: string) => boolean;
  // compose: what the bff says it runs.
  bffVersion: { release: string; settings: string } | null;
};
let puts = 0;

beforeEach(async () => {
  for (const key of (await env.INSTALLER_STATE.list()).keys) await env.INSTALLER_STATE.delete(key.name);
  fakes = await installFakes();
  net = { activity: { openShifts: 0, lastActivityAt: null }, activityKeys: [], mails: [], up: () => true, bffVersion: null };
  puts = 0;
  const outer = (globalThis.fetch as any).getMockImplementation();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (/^arcanum-[a-z]+:8080$/.test(url.host)) {
      if (!net.up(url.hostname)) throw new TypeError('fetch failed');
      if (url.hostname === 'arcanum-backend' && url.pathname === '/internal/activity') {
        net.activityKeys.push(req.headers.get('X-Installer-Key'));
        return net.activity === 404 ? new Response('Not found', { status: 404 }) : Response.json(net.activity);
      }
      if (url.hostname === 'arcanum-mailer' && url.pathname === '/send') {
        const body = (await req.json()) as any;
        net.mails.push({ to: body.message.to, subject: body.message.subject, text: body.message.text, auth: req.headers.get('Authorization') });
        return Response.json({ ok: true });
      }
      if (url.hostname === 'arcanum-bff' && url.pathname === '/version' && net.bffVersion) return Response.json(net.bffVersion);
      return Response.json({ status: 'healthy' });
    }
    return outer(input, init);
  });
  cookie = (await newSessionCookie(env as never)).cookie.split(';')[0];
});
afterEach(() => vi.restoreAllMocks());

// The installer's KV with its writes counted.
function countingKv(): KVNamespace {
  const kv = env.INSTALLER_STATE;
  return {
    get: (...a: unknown[]) => (kv.get as (...x: unknown[]) => unknown)(...a),
    put: (...a: unknown[]) => {
      puts++;
      return (kv.put as (...x: unknown[]) => unknown)(...a);
    },
    delete: (k: string) => kv.delete(k),
    list: () => kv.list(),
  } as unknown as KVNamespace;
}

async function callWith(e: object, method: string, path: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(`https://installer.test${path}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) }),
    e as never
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function configure(e: () => object, publicUrl: string) {
  const call = (m: string, p: string, b?: unknown) => callWith(e(), m, p, b);
  expect((await call('POST', '/api/address', { publicUrl })).status).toBe(200);
  expect((await call('POST', '/api/login-provider', { issuer: 'https://login.test/', clientId: 'arcanum-client', clientSecret: 'idp-client-secret-value-xyz' })).status).toBe(200);
  expect((await call('POST', '/api/admins', { emails: 'bert@scouts.test' })).status).toBe(200);
  fakes.releases.offerUpdate = true;
  expect((await call('POST', '/api/release', { version: NEXT_VERSION })).status).toBe(200);
}

async function runAll(e: () => object, onRetry?: (id: string) => void) {
  const steps = (await callWith(e(), 'GET', '/api/status')).body.steps as { id: string }[];
  for (const step of steps) {
    let r: any;
    for (let attempt = 0; attempt < 20; attempt++) {
      r = (await callWith(e(), 'POST', '/api/step', { id: step.id })).body;
      if (r.status !== 'retry') break;
      onRetry?.(step.id);
      await fast();
    }
    expect(r.status, `${step.id}: ${r.detail}`).toBe('done');
  }
}

async function mailSetUp(e: () => object) {
  expect((await callWith(e(), 'POST', '/api/mail', { provider: 'smtp', host: 'smtp.test', port: 587, username: 'u', password: 'p', fromAddress: 'kassa@scouts.test' })).status).toBe(200);
}

async function patchState(change: (s: InstallerState) => void) {
  const s = await loadState(env as never);
  change(s);
  await saveState(env as never, s);
}

describe('on Kubernetes', () => {
  let api: FakeKubeApi;
  beforeEach(() => {
    api = new FakeKubeApi();
    api.seedInstaller();
  });
  const kubeEnv = (release = NEXT_VERSION) => ({ ...(env as object), INSTALLER_STATE: countingKv(), KUBE: api.kube(), INSTALLER_DEPLOYMENT: 'arcanum-installer', INSTALLER_RELEASE: release });
  const envOf = (w: string) => api.get('Secret', `arcanum-${w}-env`)!.stringData as Record<string, string>;
  async function installed() {
    await configure(() => kubeEnv(undefined as never), 'https://kassa.scouts.test');
    await runAll(() => kubeEnv(undefined as never));
    await mailSetUp(() => kubeEnv());
  }

  it('the backend gets the installer key (the same as the bff), and the status says it updates itself', async () => {
    await installed();
    expect(envOf('backend').INSTALLER_INTERNAL_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(envOf('backend').INSTALLER_INTERNAL_KEY).toBe(envOf('bff').INSTALLER_INTERNAL_KEY);
    const status = autoUpdateStatus(await loadState(env as never));
    expect(status).toMatchObject({ ok: true, platform: 'kubernetes' });
    expect(status.reason).toBeUndefined();
  });

  it('the timer drives an update to the end: its own Deployment first, then the new installer process goes on', async () => {
    await installed();
    fakes.releases.offerSelfUpdate = true;
    // The old installer (NEXT_VERSION) at night.
    const old = startAutoUpdates(kubeEnv() as unknown as Env, { every: 0, sleep: fast });
    expect((await old.tick(daytime()))?.action).toBe('none');
    expect((await old.tick(night()))?.action).toBe('started');
    await old.runner.idle();
    // The quiet check, over the cluster's network with the shared key.
    expect(net.activityKeys).toEqual([envOf('backend').INSTALLER_INTERNAL_KEY]);
    const container = api.get('Deployment', 'arcanum-installer')!.spec.template.spec.containers[0];
    expect(container.image).toBe(`ghcr.io/arcanum-pos/arcanum-installer:${SELF_UPDATE_VERSION}`);
    let state = await loadState(env as never);
    expect(state.steps['installer:self'].status).toBe('done');
    // The old process stops there: no other step ran in it.
    expect(state.steps.secrets).toBeUndefined();
    expect(state.autoUpdate?.running?.version).toBe(SELF_UPDATE_VERSION);
    // A tick in the old process meanwhile: still nothing.
    expect((await old.tick(night()))?.action).toBe('kicked');
    await old.runner.idle();
    expect((await loadState(env as never)).steps.secrets).toBeUndefined();

    // The new installer (the Deployment's new pod) picks it up at its first tick, whatever the hour.
    const fresh = startAutoUpdates(kubeEnv(SELF_UPDATE_VERSION) as unknown as Env, { every: 0, sleep: fast });
    expect((await fresh.tick(daytime()))?.action).toBe('kicked');
    await fresh.runner.idle();
    state = await loadState(env as never);
    expect(state.installed?.version).toBe(SELF_UPDATE_VERSION);
    expect(state.autoUpdate?.running).toBeUndefined();
    expect(state.autoUpdate?.last).toMatchObject({ version: SELF_UPDATE_VERSION, ok: true });
    for (const w of ['mailer', 'devicehub', 'frontends', 'backend', 'bff']) {
      expect(api.get('Deployment', `arcanum-${w}`)!.spec.template.spec.containers[0].image, w).toBe(`ghcr.io/arcanum-pos/arcanum-${w}:${SELF_UPDATE_VERSION}`);
    }
    // The "updated" mail, through the mailer's Service, with its key.
    expect(net.mails.map((m) => m.subject)).toEqual([MESSAGES.nl.auto.mailUpdatedSubject(SELF_UPDATE_VERSION)]);
    expect(net.mails[0]).toMatchObject({ to: ['bert@scouts.test'], auth: `Bearer ${envOf('mailer').MAILER_INTERNAL_KEY}` });
  });

  it('a pod that takes a while: the runner waits between tries, in the same run', async () => {
    await installed();
    fakes.releases.offerUpdate = true;
    // Back to the previous release, then an update to NEXT_VERSION again.
    await patchState((s) => {
      s.installed = { version: '0.1.1', at: s.installed!.at };
      s.steps = {};
    });
    let polls = 0;
    const transport = api.transport;
    api.transport = async (method, path, body) => {
      if (method === 'GET' && path.endsWith('/deployments/arcanum-backend')) api.ready = ++polls > 3;
      const r = await transport(method, path, body);
      api.ready = true;
      return r;
    };
    const waits: number[] = [];
    const auto = startAutoUpdates(kubeEnv() as unknown as Env, { every: 0, sleep: (ms) => (waits.push(ms), fast()) });
    expect((await auto.tick(night()))?.action).toBe('started');
    await auto.runner.idle();
    expect((await loadState(env as never)).installed?.version).toBe(NEXT_VERSION);
    expect(waits.length).toBeGreaterThan(0);
    expect(waits.every((ms) => ms === 15000)).toBe(true);
  });

  it('a new installer that never comes up: the update fails after half an hour (and the owner hears)', async () => {
    await installed();
    fakes.releases.offerSelfUpdate = true;
    const old = startAutoUpdates(kubeEnv() as unknown as Env, { every: 0, sleep: fast });
    await old.tick(night());
    await old.runner.idle();
    await patchState((s) => (s.steps['installer:self'].at = new Date(Date.now() - 31 * 60 * 1000).toISOString()));
    expect((await old.tick(night()))?.action).toBe('kicked');
    await old.runner.idle();
    const state = await loadState(env as never);
    expect(state.autoUpdate?.running).toBeUndefined();
    expect(state.autoUpdate?.failure).toMatchObject({ version: SELF_UPDATE_VERSION, count: 1, detail: MESSAGES.nl.auto.newInstallerMissing });
    expect(net.mails.map((m) => m.subject)).toEqual([MESSAGES.nl.auto.mailFailedSubject(SELF_UPDATE_VERSION)]);
  });

  it('quiet check over the network: an open shift holds it; a backend without the check (404): the window only', async () => {
    await installed();
    fakes.releases.offerSelfUpdate = true;
    const auto = startAutoUpdates(kubeEnv() as unknown as Env, { every: 0, sleep: fast });
    net.activity = { openShifts: 1, lastActivityAt: null };
    expect((await auto.tick(night()))).toMatchObject({ action: 'busy', detail: 'shift' });
    net.activity = { openShifts: 0, lastActivityAt: new Date(night(1).getTime() - 10 * 60 * 1000).toISOString() };
    expect((await auto.tick(night(1)))).toMatchObject({ action: 'busy', detail: 'activity' });
    // Unreachable: not quiet.
    net.up = (h) => h !== 'arcanum-backend';
    expect((await auto.tick(night(2)))).toMatchObject({ action: 'busy', detail: 'unknown' });
    net.up = () => true;
    net.activity = 404;
    expect((await auto.tick(night(3)))?.action).toBe('started');
    await auto.runner.idle();
  });

  it('idle ticks write nothing', async () => {
    await installed();
    const auto = startAutoUpdates(kubeEnv() as unknown as Env, { every: 0, sleep: fast });
    const before = puts;
    expect((await auto.tick(daytime()))?.action).toBe('none');
    // In the window, nothing newer.
    expect((await auto.tick(night()))?.action).toBe('none');
    expect(puts).toBe(before);
  });

  it('the timer: once shortly after start, then every 10 minutes', async () => {
    let reads = 0;
    const kv = { get: async () => (reads++, null), put: async () => undefined, delete: async () => undefined, list: async () => ({ keys: [] }) };
    vi.useFakeTimers();
    try {
      const auto = startAutoUpdates({ ...(env as object), INSTALLER_STATE: kv } as unknown as Env, { every: 600_000, firstAfter: 5_000 });
      expect(reads).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reads).toBe(1);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(reads).toBe(2);
      auto.stop();
      await vi.advanceTimersByTimeAsync(1_200_000);
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('with Docker (the socket)', () => {
  let engine: FakeDockerEngine;
  beforeEach(() => {
    engine = new FakeDockerEngine();
    engine.seedInstaller();
    net.up = (host) => {
      const c = engine.get(host);
      return !!c?.State.Running && !c.State.Restarting;
    };
  });
  const dockerEnv = (release?: string) => ({ ...(env as object), INSTALLER_STATE: countingKv(), DOCKER: engine.docker(), INSTALLER_CONTAINER: 'arcanum-installer', ...(release ? { INSTALLER_RELEASE: release } : {}) });
  const envOf = (w: string) => Object.fromEntries((engine.get(`arcanum-${w}`)!.Config.Env as string[]).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));

  it('the timer drives an update to the end: images in the background, the helper swaps the installer, the new one goes on', async () => {
    await configure(() => dockerEnv(), 'https://kassa.scouts.test');
    await runAll(() => dockerEnv());
    await mailSetUp(() => dockerEnv(NEXT_VERSION));
    expect(envOf('backend').INSTALLER_INTERNAL_KEY).toBe(envOf('bff').INSTALLER_INTERNAL_KEY);
    fakes.releases.offerSelfUpdate = true;

    const old = startAutoUpdates(dockerEnv(NEXT_VERSION) as unknown as Env, { every: 0, sleep: fast });
    expect((await old.tick(night()))?.action).toBe('started');
    await old.runner.idle();
    expect(net.activityKeys).toEqual([envOf('backend').INSTALLER_INTERNAL_KEY]);
    let state = await loadState(env as never);
    expect(state.steps['installer:self'].status).toBe('done');
    expect(engine.get('arcanum-installer-update')?.Config.Image).toBe(`ghcr.io/arcanum-pos/arcanum-installer:${SELF_UPDATE_VERSION}`);
    expect(state.steps.secrets).toBeUndefined();

    const fresh = startAutoUpdates(dockerEnv(SELF_UPDATE_VERSION) as unknown as Env, { every: 0, sleep: fast });
    expect((await fresh.tick(night()))?.action).toBe('kicked');
    await fresh.runner.idle();
    state = await loadState(env as never);
    expect(state.installed?.version).toBe(SELF_UPDATE_VERSION);
    expect(state.autoUpdate?.last).toMatchObject({ version: SELF_UPDATE_VERSION, ok: true });
    expect(engine.get('arcanum-backend')!.Config.Image).toBe(`ghcr.io/arcanum-pos/arcanum-backend:${SELF_UPDATE_VERSION}`);
    expect(net.mails.map((m) => m.subject)).toEqual([MESSAGES.nl.auto.mailUpdatedSubject(SELF_UPDATE_VERSION)]);
  });
});

describe('compose mode', () => {
  let files: Record<string, string>;
  let runningInstaller = '0.1.0';
  beforeEach(() => {
    files = {};
    runningInstaller = '0.1.0';
    net.up = () => net.bffVersion !== null;
  });
  const composeEnv = () => ({
    ...(env as object),
    INSTALLER_STATE: countingKv(),
    COMPOSE: { write: async (written: Record<string, string>) => Object.assign(files, written) },
    COMPOSE_COMMAND: 'nerdctl compose up -d',
    COMPOSE_HOST_DIR: '/srv/arcanum',
    INSTALLER_RELEASE: runningInstaller,
    INSTALLER_ENV: { INSTALLER_TARGET: 'compose', BOOTSTRAP_CONFIG: '{"version":1,"target":"docker"}', COMPOSE_COMMAND: 'nerdctl compose up -d', COMPOSE_HOST_DIR: '/srv/arcanum' },
  });
  // The owner's host: `compose up -d` in the folder.
  function composeUp() {
    const c = parse(files['compose.yaml']);
    runningInstaller = c.services.installer.environment.INSTALLER_RELEASE;
    net.bffVersion = { release: c.services['arcanum-bff'].environment.ARCANUM_VERSION, settings: c.services['arcanum-bff'].environment.ARCANUM_SETTINGS };
  }
  async function installed() {
    await configure(composeEnv, 'http://localhost:8000');
    const call = (id: string) => callWith(composeEnv(), 'POST', '/api/step', { id });
    expect((await call('secrets')).body.status).toBe('done');
    expect((await call('compose:write')).body.status).toBe('done');
    composeUp();
    expect((await call('compose:apply')).body.status).toBe('done');
    expect((await call('verify')).body.status).toBe('done');
    await mailSetUp(composeEnv);
    fakes.releases.offerSelfUpdate = true;
    // The installer's own environment carries the host folder into the next compose.yaml.
    expect(parse(files['compose.yaml']).services.installer.environment.COMPOSE_HOST_DIR).toBe('/srv/arcanum');
  }

  it('compose.yaml written only in a quiet window; the host applies it: done, and the mail', async () => {
    await installed();
    const written = files['compose.yaml'];
    let auto = startAutoUpdates(composeEnv() as unknown as Env, { every: 0, sleep: fast });
    expect((await auto.tick(daytime()))?.action).toBe('none');
    net.activity = { openShifts: 2, lastActivityAt: null };
    expect((await auto.tick(night()))?.action).toBe('busy');
    expect(files['compose.yaml']).toBe(written);
    net.activity = { openShifts: 0, lastActivityAt: null };
    expect((await auto.tick(night(1)))?.action).toBe('started');
    await auto.runner.idle();
    expect(parse(files['compose.yaml']).services['arcanum-backend'].image).toBe(`ghcr.io/arcanum-pos/arcanum-backend:${SELF_UPDATE_VERSION}`);
    let state = await loadState(env as never);
    expect(state.steps['compose:write'].status).toBe('done');
    expect(state.steps['compose:apply']?.status).not.toBe('done');
    const status = autoUpdateStatus(state);
    expect(status).toMatchObject({ ok: true, platform: 'compose', composeWaitingSince: state.steps['compose:write'].at, running: { version: SELF_UPDATE_VERSION } });

    // The host's timer: `compose up -d` - a new installer container.
    composeUp();
    auto = startAutoUpdates(composeEnv() as unknown as Env, { every: 0, sleep: fast });
    expect((await auto.tick(daytime()))?.action).toBe('kicked');
    await auto.runner.idle();
    state = await loadState(env as never);
    expect(state.installed?.version).toBe(SELF_UPDATE_VERSION);
    expect(state.autoUpdate?.last).toMatchObject({ version: SELF_UPDATE_VERSION, ok: true });
    expect(net.mails.map((m) => m.subject)).toEqual([MESSAGES.nl.auto.mailUpdatedSubject(SELF_UPDATE_VERSION)]);
  });

  it('not applied: after an hour reason composeTimer (no failure, no pause), one mail after 24 hours', async () => {
    await installed();
    const auto = startAutoUpdates(composeEnv() as unknown as Env, { every: 0, sleep: fast });
    expect((await auto.tick(night()))?.action).toBe('started');
    await auto.runner.idle();
    let state = await loadState(env as never);
    const since = Date.parse(state.steps['compose:write'].at);
    expect(autoUpdateStatus(state, new Date(since + 30 * 60 * 1000)).reason).toBeUndefined();
    expect(autoUpdateStatus(state, new Date(since + 61 * 60 * 1000))).toMatchObject({ ok: false, reason: 'composeTimer' });
    // Ticks meanwhile: it waits, nothing fails, no mail yet.
    for (let i = 0; i < 3; i++) {
      expect((await auto.tick(daytime()))?.action).toBe('kicked');
      await auto.runner.idle();
    }
    expect(net.mails).toEqual([]);
    // A day later: one mail with the cron line.
    await patchState((s) => (s.steps['compose:write'].at = new Date(Date.now() - 25 * HOUR).toISOString()));
    for (let i = 0; i < 3; i++) {
      await auto.tick(daytime());
      await auto.runner.idle();
    }
    expect(net.mails.map((m) => m.subject)).toEqual([MESSAGES.nl.auto.mailComposeSubject(SELF_UPDATE_VERSION)]);
    expect(net.mails[0].text).toContain('*/10 * * * * cd /srv/arcanum && nerdctl compose up -d');
    state = await loadState(env as never);
    expect(state.autoUpdate?.running?.version).toBe(SELF_UPDATE_VERSION);
    expect(state.autoUpdate?.failure).toBeUndefined();
    expect(state.autoUpdate?.paused).toBeUndefined();
    // Applied after all: it completes.
    composeUp();
    const fresh = startAutoUpdates(composeEnv() as unknown as Env, { every: 0, sleep: fast });
    await fresh.tick(daytime());
    await fresh.runner.idle();
    expect((await loadState(env as never)).installed?.version).toBe(SELF_UPDATE_VERSION);
  });

  it('the page gets the timer lines, for cron and systemd, with the folder', async () => {
    await installed();
    const info = (await callWith(composeEnv(), 'GET', '/api/auto-update')).body;
    expect(info.compose).toMatchObject({ folder: '/srv/arcanum', command: 'nerdctl compose up -d', cron: '*/10 * * * * cd /srv/arcanum && nerdctl compose up -d' });
    expect(info.compose.systemdService).toContain('WorkingDirectory=/srv/arcanum');
    expect(info.compose.systemdService).toContain("ExecStart=/bin/sh -c 'nerdctl compose up -d'");
    expect(info.compose.systemdTimer).toContain('OnUnitActiveSec=10min');
    // Without the folder: a placeholder.
    expect(composeTimerLines('docker compose up -d', null).cron).toBe('*/10 * * * * cd /path/to/arcanum && docker compose up -d');
  });
});

describe('texts', () => {
  it('the page and the mails in nl, fr and en, without long dashes', () => {
    for (const lang of ['nl', 'fr', 'en'] as const) {
      const m = MESSAGES[lang];
      const texts = [m.script.autoComposeHint, m.script.autoComposeSystemd, m.script.autoComposeWaiting, m.script.autoComposeTimer, m.auto.newInstallerMissing, m.auto.mailComposeSubject('1.2.3'), m.auto.mailComposeText('1.2.3', '*/10 * * * * cd /x && y', 'https://x')];
      for (const text of texts) {
        expect(text, lang).toBeTruthy();
        expect(text, lang).not.toMatch(/[\u2013\u2014]/);
      }
      expect(m.script.autoComposeHint).toContain('{command}');
      const html = page(lang);
      expect(html).toContain('data-auto-compose');
      expect(html).not.toContain('autoSelfHosted');
    }
  });
});
