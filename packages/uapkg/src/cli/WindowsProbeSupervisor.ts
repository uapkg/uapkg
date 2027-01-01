import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createWindowsProbeJob, type WindowsProbeJob } from '#cli/cli/WindowsProbeJob.ts';

// Reserve the tail of the existing overall deadline. Leave time to send the
// acknowledgement and close IPC before the CLI's independent watchdog fires.
export const cleanupReserveMs = 2_000;

async function drain(job: WindowsProbeJob, closed: () => boolean): Promise<boolean> {
  const deadline = performance.now() + cleanupReserveMs - 250;
  const active = job.activeProcesses();
  // A successful tool may have left a descendant without inherited stdio.
  if (active !== 0 && !job.terminate()) return false;
  if (active === undefined) return false;
  for (;;) {
    const remaining = job.activeProcesses();
    if (remaining === undefined) return false;
    if (remaining === 0 && closed()) return true;
    if (performance.now() >= deadline) return false;
    await delay(20);
  }
}

/** Only this private process loads FFI. No tool may start before assignment and the CLI's start message. */
export async function runWindowsProbeSupervisor(command: { executable: string; args: string[] }): Promise<void> {
  const job = createWindowsProbeJob();
  if (typeof job === 'string') {
    process.send?.(job);
    return;
  }

  let worker: ChildProcess | undefined;
  let closed = false;
  let stopping = false;
  let attached = false;
  let started = false;
  let confirmed = false;
  try {
    const child = spawn(command.executable, command.args, {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    worker = child;
    let signalStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      signalStop = resolve;
    });
    const cancel = () => {
      stopping = true;
      signalStop();
    };
    const onSend = (error: Error | null) => {
      if (error) cancel();
    };
    const onParent = (message: unknown) => {
      if (message === 'stop') cancel();
      else if (message === 'start' && attached && !stopping && !started) {
        started = true;
        child.send('start', onSend);
      }
    };
    child.on('error', cancel);
    child.once('close', (code) => {
      closed = true;
      if (code !== 0) process.exitCode = 1;
      cancel();
    });
    child.on('message', (message) => {
      if (stopping || !process.connected) return;
      if (!started && message === 'ready') process.send?.('supervised', onSend);
      else if (started && message && typeof message === 'object') process.send?.(message, onSend);
    });
    // Open the process while spawn still holds its handle and before yielding.
    if (!child.pid || !job.attach(child.pid)) return;
    attached = true;
    process.once('disconnect', cancel);
    process.on('message', onParent);
    try {
      if (!process.connected) cancel();
      await stopped;
      confirmed = await drain(job, () => closed);
    } finally {
      process.off('message', onParent);
      process.off('disconnect', cancel);
    }
  } catch {
    // A failed native call must never expose implementation details or allow
    // an uncontained fallback. Closing the sole handle is the last safeguard.
    process.exitCode = 1;
  } finally {
    stopping = true;
    job.close();
    if (worker && !closed) {
      worker.kill('SIGKILL');
      if (worker.connected) worker.disconnect();
      worker.unref();
    }
    if (process.connected) process.send?.(!attached ? 'job-failed' : confirmed ? 'drained' : 'unconfirmed');
  }
}
