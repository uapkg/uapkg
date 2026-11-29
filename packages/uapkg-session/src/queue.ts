import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { SessionBatch, SessionEvent, SessionHeader } from '#session/types.ts';

export const MAX_BATCH_BYTES = 65_536;
export const MAX_BATCH_EVENTS = 1_000;
const MAX_PENDING = 32;
export const MAX_AGE = 24 * 60 * 60 * 1_000;
const FILE_NAME = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.(open|ready|busy)$/;

export function queueDirectory(profileRoot: string): string {
  return join(profileRoot, 'telemetry', 'pending');
}

function list(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && FILE_NAME.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function discard(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* Another sender or the opt-out may already have retired it. */
  }
}

/** With a policy, preserve every journal whose originating directory still permits delivery. */
export function discardPending(profileRoot: string, enabled?: (cwd: string) => boolean): void {
  const directory = queueDirectory(profileRoot);
  for (const name of list(directory)) {
    const file = join(directory, name);
    if (enabled) {
      try {
        const journal = readJournal(file);
        if (journal && enabled(journal.cwd)) continue;
      } catch {
        /* Unknown provenance cannot authorize delivery. */
      }
    }
    discard(file);
  }
}

export function pendingFiles(directory: string, currentSession?: string): string[] {
  const pending: { path: string; modified: number }[] = [];
  for (const name of list(directory)) {
    let file = join(directory, name);
    try {
      const stat = lstatSync(file);
      const age = Date.now() - stat.mtimeMs;
      if (age > MAX_AGE) {
        discard(file);
        continue;
      }
      if (age < 0 && name.endsWith('.ready')) continue;
      if (name.endsWith('.open') && !name.startsWith(currentSession + '.')) continue;
      // A sender that was killed while waiting for HTTP can leave a claim behind.
      if (name.endsWith('.busy') && age < 60_000) continue;
      if (!name.endsWith('.ready')) {
        const ready = file.replace(/\.(open|busy)$/, '.ready');
        renameSync(file, ready);
        file = ready;
      }
      pending.push({ path: file, modified: stat.mtimeMs });
    } catch {
      /* Race with another sender. */
    }
  }
  pending.sort((a, b) => a.modified - b.modified);
  for (const old of pending.splice(0, Math.max(0, pending.length - MAX_PENDING))) discard(old.path);
  return pending.map((entry) => entry.path);
}

function shrinkCrash(event: SessionEvent, available: number): string | undefined {
  if (event.type !== 'crash') return undefined;
  const shortened = {
    ...event,
    name: event.name.slice(0, 128),
    message: event.message.slice(0, 1024),
    stack: '',
    truncated: true,
  };
  const stack = event.stack ?? '';
  let lo = 0;
  let hi = Math.min(stack.length, MAX_BATCH_BYTES);
  while (lo < hi) {
    const middle = Math.ceil((lo + hi) / 2);
    shortened.stack = stack.slice(0, middle);
    if (Buffer.byteLength(JSON.stringify(shortened)) <= available) lo = middle;
    else hi = middle - 1;
  }
  // Preserve whole code points when cutting a UTF-16 surrogate pair.
  shortened.stack = stack.slice(0, lo).replace(/[\uD800-\uDBFF]$/u, '');
  const json = JSON.stringify(shortened);
  return Buffer.byteLength(json) <= available ? json : undefined;
}

/** An append-only local journal lets the detached sender recover events after a hard exit.
 * A completed batch is published by atomic rename. The foreground never waits for HTTP. */
export class BatchJournal {
  private active?: string;
  private bytes = 0;
  private count = 0;
  constructor(
    private readonly directory: string,
    private readonly header: SessionHeader,
    private readonly wake: () => void,
    private readonly cwd = process.cwd(),
  ) {}

  append(event: SessionEvent): void {
    const emptyBytes = Buffer.byteLength(JSON.stringify({ ...this.header, events: [] }));
    let json = JSON.stringify(event);
    if (Buffer.byteLength(json) > MAX_BATCH_BYTES - emptyBytes) {
      const smaller = shrinkCrash(event, MAX_BATCH_BYTES - emptyBytes);
      if (!smaller) return;
      json = smaller;
    }
    const size = Buffer.byteLength(json);
    if (this.count && (this.bytes + 1 + size > MAX_BATCH_BYTES || this.count === MAX_BATCH_EVENTS)) this.seal();
    if (!this.active) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.active = join(this.directory, this.header.sessionId + '.' + randomUUID() + '.open');
      // The local journal carries the policy location separately from the wire envelope.
      writeFileSync(this.active, JSON.stringify({ cwd: this.cwd, header: this.header }) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      this.bytes = emptyBytes;
    }
    appendFileSync(this.active, json + '\n');
    this.bytes += size + (this.count ? 1 : 0);
    this.count++;
    if (this.bytes === MAX_BATCH_BYTES || this.count === MAX_BATCH_EVENTS) this.seal();
  }

  seal(): void {
    if (!this.active) return;
    renameSync(this.active, this.active.replace(/\.open$/, '.ready'));
    this.active = undefined;
    this.count = 0;
    this.wake();
  }
}

function readJournal(file: string): { cwd: string; header: SessionHeader; lines: string[] } | undefined {
  // Allow local path metadata in addition to the bounded wire payload.
  if (lstatSync(file).size > MAX_BATCH_BYTES + MAX_BATCH_EVENTS + 128 * 1024) return undefined;
  const lines = readFileSync(file, 'utf8').split('\n');
  const saved = JSON.parse(lines.shift()!);
  if (typeof saved?.cwd !== 'string' || !isAbsolute(saved.cwd) || saved.header?.schemaVersion !== 1) return undefined;
  // An abruptly interrupted append may leave an incomplete final line.
  lines.pop();
  return { cwd: saved.cwd, header: saved.header, lines };
}

export function readBatch(file: string, enabled?: (cwd: string) => boolean): SessionBatch | undefined {
  const journal = readJournal(file);
  if (!journal || (enabled && !enabled(journal.cwd))) return undefined;
  const { header, lines } = journal;
  if (lines.length === 0 || lines.length > MAX_BATCH_EVENTS) return undefined;
  const body = { ...header, events: lines.map((line) => JSON.parse(line) as SessionEvent) };
  return Buffer.byteLength(JSON.stringify(body)) <= MAX_BATCH_BYTES ? body : undefined;
}
