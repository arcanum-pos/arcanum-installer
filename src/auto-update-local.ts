// Automatic updates self-hosted (Kubernetes, Docker, compose): the Node
// installer drives them itself. A timer calls the same tick as Cloudflare's
// cron (auto-update.ts autoUpdateTick: the window, the wait, the quiet
// check, postponing, the mails) every 10 minutes - and once at start, so a
// new installer process (after its own update, or a restart) picks a
// running update up. Once an update runs, the steps go back to back in this
// process (runnerStep: the same driveStep as the page, under the same lock);
// a "retry" (an image still downloading, a pod rolling out) waits 15 s.
// No Durable Object and no per-invocation limits here.
import type { Env } from './env';
import { autoUpdateTick, runnerStep, type TickResult } from './auto-update';

export const LOCAL_TICK_MS = 10 * 60 * 1000;

export interface LocalRunner {
  kick(): void;
  busy(): boolean;
  // Tests: the run under way (resolves when it stops).
  idle(): Promise<void>;
}

// The runner of this process. `env` is completed by the caller with it
// (env.AUTO_UPDATE_LOCAL), so the tick can wake it.
export function localRunner(env: () => Env, sleep: (ms: number) => Promise<void> = (ms) => new Promise<void>((r) => setTimeout(r, ms))): LocalRunner {
  let run: Promise<void> | null = null;
  const loop = async () => {
    for (;;) {
      let next: number | null;
      try {
        next = (await runnerStep(env())).next;
      } catch (err) {
        // KV, the release, the network: the next tick tries again.
        console.error('arcanum installer: automatic update', (err as Error).message);
        next = null;
      }
      if (next === null) return;
      if (next > 0) await sleep(next);
    }
  };
  return {
    kick() {
      if (run) return;
      run = loop().finally(() => {
        run = null;
      });
    },
    busy: () => run !== null,
    idle: async () => {
      while (run) await run;
    },
  };
}

// The env with its runner, and the timer: once shortly after start, then
// every 10 minutes (`every: 0`: no timer - tests call tick themselves).
export function startAutoUpdates(
  base: Env,
  options: { every?: number; firstAfter?: number; sleep?: (ms: number) => Promise<void> } = {}
): { env: Env; runner: LocalRunner; stop(): void; tick(now?: Date): Promise<TickResult | undefined> } {
  const { every = LOCAL_TICK_MS, firstAfter = 5_000, sleep } = options;
  const env: Env = { ...base };
  const runner = localRunner(() => env, sleep);
  env.AUTO_UPDATE_LOCAL = runner;
  const tick = (now?: Date) =>
    autoUpdateTick(env, now).then(
      (r) => {
        if (r.action !== 'none') console.log('arcanum installer: automatic update', r.action, r.detail ?? '');
        return r;
      },
      (err: Error) => {
        console.error('arcanum installer: automatic update tick failed', err.message);
        return undefined;
      }
    );
  const timers = every > 0 ? [setTimeout(() => void tick(), firstAfter), setInterval(() => void tick(), every)] : [];
  return {
    env,
    runner,
    tick,
    stop() {
      for (const t of timers) clearTimeout(t as ReturnType<typeof setTimeout>);
    },
  };
}
