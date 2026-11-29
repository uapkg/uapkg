import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { ClientInvocation } from '@uapkg/client';
import { BatchJournal, queueDirectory } from '#session/queue.ts';
import type { EventData, PackageEvent, TimingName } from '#session/types.ts';

export interface Recorder {
  readonly client?: ClientInvocation;
  setCommand(name: string): void;
  timing(name: TimingName, durationMs: number): void;
  measure<T>(name: TimingName, operation: () => Promise<T>): Promise<T>;
  package(event: PackageEvent): void;
  diagnostic(code: string): void;
  crash(error: unknown): void;
  complete(exitCode: number): void;
}

export const disabledRecorder: Recorder = {
  setCommand() {},
  timing() {},
  measure: (_, operation) => operation(),
  package() {},
  diagnostic() {},
  crash() {},
  complete() {},
};

export function startSession(
  client: ClientInvocation,
  options: {
    profileRoot: string;
    apiOrigin?: string;
    cwd?: string;
    executable: string;
    engineArgs: string[];
    enabled: (cwd: string, refresh?: boolean) => boolean;
  },
): Recorder {
  const cwd = options.cwd ?? process.cwd();
  const child = spawn(options.executable, [...options.engineArgs, '--internal-session-sender', client.sessionId], {
    cwd: tmpdir(),
    env: { ...process.env, UAPKG_INTERNAL_SESSION_CWD: cwd },
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
  child.channel?.unref();
  const wake = () => {
    if (child.connected)
      try {
        child.send('ready', () => {});
      } catch {
        /* Already exited. */
      }
  };
  const header = { schemaVersion: 1 as const, ...client, startedAt: new Date(performance.timeOrigin).toISOString() };
  const journal = new BatchJournal(queueDirectory(options.profileRoot), header, wake, cwd, options.apiOrigin);
  let done = false;
  let firstCode: string | undefined;
  const remember = (event: EventData) => {
    if (done) return;
    try {
      if (!options.enabled(cwd)) {
        finish(false);
        return;
      }
      journal.append({ ...event, eventId: randomUUID(), offsetMs: Math.max(0, Math.round(performance.now())) });
    } catch {
      /* A read-only/full filesystem has no bearing on command behavior. */
    }
  };
  const finish = (publish = true) => {
    if (done) return;
    done = true;
    try {
      if (publish && options.enabled(cwd, true)) journal.seal();
      else journal.discard();
    } catch {
      /* The worker also sees any surviving open journal. */
    }
    if (child.connected)
      try {
        child.disconnect();
      } catch {
        /* Already exited. */
      }
  };
  return {
    client,
    setCommand(name) {
      client.context.command = name;
    },
    timing(name, durationMs) {
      remember({ type: 'timing', name, durationMs: Math.max(0, Math.round(durationMs)) });
    },
    async measure(name, operation) {
      const start = performance.now();
      try {
        return await operation();
      } finally {
        this.timing(name, performance.now() - start);
      }
    },
    package: remember,
    diagnostic(code) {
      if (/^[A-Z][A-Z0-9_]{0,127}$/.test(code)) firstCode ??= code;
    },
    crash(error) {
      if (done) return;
      try {
        remember({
          type: 'crash',
          name:
            error instanceof Error && typeof error.name === 'string' ? error.name.slice(0, 128) || 'Error' : 'Error',
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
        });
      } finally {
        finish();
      }
    },
    complete(exitCode) {
      if (done) return;
      try {
        remember({
          type: 'command.completed',
          outcome: exitCode === 0 ? 'success' : 'failure',
          exitCode,
          durationMs: Math.max(0, Math.round(performance.now())),
          ...(exitCode !== 0 && firstCode ? { diagnosticCode: firstCode } : {}),
        });
      } finally {
        finish();
      }
    },
  };
}
