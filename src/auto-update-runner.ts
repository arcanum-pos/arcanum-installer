// The runner of an automatic update: one SQLite-backed Durable Object of the
// installer's own Worker (Workers Free allows only those), binding
// AUTO_UPDATE_RUNNER, one instance ('auto-update'). The cron (every 10
// minutes) decides an update may start and wakes it; its alarm then runs
// ONE step (auto-update.ts runnerStep: the same driveStep as the setup page,
// the state in KV under the same lock) and sets the next alarm right away -
// every step a fresh invocation with its own limits, the whole update a
// minute or two. Alarms live in the object's storage, so one set before the
// installer's own update runs the new code.
//
// A plain class (no `cloudflare:workers` import): the self-hosted build
// (node.ts → index.ts) bundles this file too, and never uses it.
import type { Env } from './env';
import { runnerStep } from './auto-update';
import { RUNNER_SAFETY_MS } from './auto-update-rules';

// Tests only: what the alarm runs with (the fakes' backend and mailer).
export const runnerHooks: { env: (env: Env) => Env; steps: number } = { env: (env) => env, steps: 0 };

export class AutoUpdateRunner {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env
  ) {}

  // POST /kick: run the next step now, unless an alarm is already due.
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/kick') return new Response('Not found', { status: 404 });
    if ((await this.state.storage.getAlarm()) === null) await this.state.storage.setAlarm(Date.now());
    return new Response(null, { status: 204 });
  }

  async alarm(): Promise<void> {
    // Should this invocation be cut off (the installer's own deploy), the
    // safety alarm carries on; the lock is the runner's own then.
    await this.state.storage.setAlarm(Date.now() + RUNNER_SAFETY_MS);
    let next: number | null = null;
    try {
      const outcome = await runnerStep(runnerHooks.env(this.env));
      runnerHooks.steps++;
      next = outcome.next;
      if (outcome.result.action !== 'none') console.log('arcanum-installer: automatic update', outcome.result.action, outcome.result.detail ?? '');
    } catch (err) {
      // Not the step itself (driveStep records those): KV or the release
      // index unreachable - try again shortly; the cron's watchdog stays.
      console.error('arcanum-installer: automatic update runner', (err as Error).message);
      next = RUNNER_SAFETY_MS;
    }
    if (next === null) await this.state.storage.deleteAlarm();
    else await this.state.storage.setAlarm(Date.now() + next);
  }
}
