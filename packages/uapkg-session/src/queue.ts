import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { ENGINE_AGENT_LIMIT, ENGINE_READ_FAILED } from '#session/engineAgent.ts';
import type { SessionBatch, SessionEvent, SessionHeader } from '#session/types.ts';

export const MAX_BATCH_BYTES = 65_536;
export const MAX_BATCH_EVENTS = 1_000;
export const MAX_SESSION_BYTES = 95 * 1024;
const MAX_PENDING = 32;
const SUMMARY_CHECKPOINT_MS = 1000;
// Each UTF-16 unit can require six ASCII bytes after JSON escaping. Include the key and separator.
const ENGINE_AGENT_RESERVE = Buffer.byteLength(JSON.stringify({ engineAgent: '\0'.repeat(ENGINE_AGENT_LIMIT) })) - 1;
export const MAX_AGE = 24 * 60 * 60 * 1_000;
const FILE_NAME = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.(open|ready|busy|summary|tmp|closed-\d+)$/;

export function queueDirectory(profileRoot: string): string {
  return join(profileRoot, 'sessions', 'pending');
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
export function discardPending(
  profileRoot: string,
  keep?: (cwd: string, startedAt: string, apiOrigin?: string) => boolean,
): void {
  const directory = queueDirectory(profileRoot);
  for (const name of list(directory)) {
    const file = join(directory, name);
    if (keep) {
      // An active collector publishes temporary snapshots atomically. Its final journal
      // is checked again on delivery; abandoned temporary files expire with the queue.
      if (name.endsWith('.tmp')) continue;
      try {
        const journal = readJournal(file);
        if (journal && keep(journal.cwd, journal.header.startedAt, journal.apiOrigin)) continue;
      } catch {
        /* Unknown provenance cannot authorize delivery. */
      }
    }
    discard(file);
  }
}

function markReady(file: string): void {
  // The sender compares mtime with Date.now(). A filesystem write can round up to the next millisecond.
  const now = new Date(Date.now());
  utimesSync(file, now, now);
  renameSync(file, file.replace(/\.(open|summary)$/, '.ready'));
}

/** Called only by the foreground at completion or its own sender after IPC disconnect.
 * A durable summary supersedes every private detail batch, even after a hard exit
 * between publishing the summary snapshot and deleting an old detail file. */
function publishSession(directory: string, sessionId: string, engineAgent = ENGINE_READ_FAILED): void {
  const owned = list(directory).filter((name) => name.startsWith(sessionId + '.'));
  const summary = owned.find((name) => name.endsWith('.summary'));
  const publish: string[] = [];
  for (const name of owned) {
    const file = join(directory, name);
    if (name.endsWith('.tmp')) discard(file);
    if (name.endsWith('.open')) {
      if (summary) unlinkSync(file);
      else publish.push(file);
    }
  }
  if (summary) {
    const file = join(directory, summary);
    // A hard kill during the first checkpoint can leave the old detail file under
    // this name. Only publish a completed marker snapshot.
    let events: SessionEvent[] | undefined;
    try {
      events = readBatch(file)?.events;
    } catch {
      // A damaged snapshot also supersedes the details.
    }
    if (
      events?.[0]?.type === 'session_size_reached' &&
      (events.length === 1 || (events.length === 2 && events[1]?.type === 'crash'))
    ) {
      publish.push(file);
    } else discard(file);
  }
  // Freeze every header while private. No other sender can claim a batch until this completes.
  const journals = [];
  for (const file of publish) {
    try {
      const saved = readJournal(file);
      if (saved) {
        journals.push({ file, saved });
        continue;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    // A process can die while starting its next batch. Earlier intact batches are still eligible.
    discard(file);
  }
  const frozen = journals.find(({ saved }) => !saved.pendingEngineAgent && saved.header.context.engineAgent)?.saved
    .header.context.engineAgent;
  for (const { file, saved } of journals) {
    if (!saved.pendingEngineAgent) continue; // Includes older journals queued before engine discovery.
    const { cwd, apiOrigin, header, lines } = saved;
    const context = { ...header.context, engineAgent: frozen ?? engineAgent };
    const serialized = JSON.stringify({ cwd, apiOrigin, header: { ...header, context } });
    const tmp = file.replace(/\.(open|summary)$/, '.tmp');
    writeFileSync(tmp, [serialized, ...lines, ''].join('\n'), { mode: 0o600 });
    renameSync(tmp, file);
  }
  for (const { file } of journals) markReady(file);
  for (const name of owned) {
    if (name.includes('.closed-')) discard(join(directory, name));
  }
}

/** Only completed foregrounds leave a handoff. Its owner PID changes atomically on recovery. */
function recoverHandoffs(directory: string, names: string[], apiOrigin?: string): boolean {
  let claimed = false;
  for (const name of names) {
    const suffix = name.lastIndexOf('.closed-');
    if (suffix < 0) continue;
    const pid = Number(name.slice(suffix + '.closed-'.length));
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) continue;
    try {
      process.kill(pid, 0);
      continue; // The originating sender (or another rescuer) still owns the handoff.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
    }
    const file = join(directory, name);
    try {
      const handoff = readJournal(file);
      if (!handoff || (apiOrigin && handoff.apiOrigin && handoff.apiOrigin !== apiOrigin)) continue;
      const claim = join(directory, name.slice(0, suffix) + '.closed-' + process.pid);
      renameSync(file, claim);
      claimed = true;
      publishSession(directory, name.slice(0, 36));
    } catch {
      // Another sender or an opt-out may win. A failed claim remains recoverable after its owner exits.
    }
  }
  return claimed;
}

export function pendingFiles(
  directory: string,
  currentSession?: string,
  apiOrigin?: string,
  engineAgent?: string,
): string[] {
  if (currentSession) {
    try {
      publishSession(directory, currentSession, engineAgent);
    } catch {
      // A concurrent opt-out can discard the session.
    }
  }
  let names = list(directory);
  if (recoverHandoffs(directory, names, apiOrigin)) names = list(directory);
  const pending: { path: string; started: number; modified: number }[] = [];
  const now = Date.now();
  for (const name of names) {
    let file = join(directory, name);
    try {
      const stat = lstatSync(file);
      const modified = stat.mtime.getTime();
      const age = now - modified;
      const ready = name.endsWith('.ready');
      const busy = name.endsWith('.busy');
      if (!ready && !busy && age <= MAX_AGE) continue;
      // A sender that was killed while waiting for HTTP can leave a claim behind.
      if (busy && age < 60_000) continue;
      let journal: ReturnType<typeof readJournal>;
      try {
        journal = readJournal(file);
      } catch (error) {
        // A corrupt header cannot identify a session or authorize a delivery.
        if (error instanceof SyntaxError) discard(file);
        continue;
      }
      if (apiOrigin && journal?.apiOrigin && journal.apiOrigin !== apiOrigin) continue;
      const started = Date.parse(journal?.header.startedAt ?? '');
      if (!Number.isFinite(started) || age > MAX_AGE || now - started > MAX_AGE) {
        discard(file);
        continue;
      }
      if (busy) {
        const ready = file.replace(/\.busy$/, '.ready');
        renameSync(file, ready);
        file = ready;
      }
      pending.push({ path: file, started, modified });
    } catch {
      /* Race with another sender. */
    }
  }
  // Deferred and eligible batches share the same cap. A Retry-After updates the
  // file's mtime, so use the invocation's original start to decide which to evict.
  pending.sort((a, b) => a.started - b.started || a.modified - b.modified);
  for (const old of pending.splice(0, Math.max(0, pending.length - MAX_PENDING))) discard(old.path);
  return pending.filter((entry) => entry.modified <= now).map((entry) => entry.path);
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

/** Keep ordinary batches private until the invocation ends. Once their estimated
 * JSON bodies exceed the session allowance, retain only counts and a critical crash. */
export class BatchJournal {
  private active?: string;
  private batchBytes = 0;
  private batchCount = 0;
  private sessionBytes = 0;
  private eventBytes = 0;
  private eventCount = 0;
  private summary?: { path: string; eventId: string; offsetMs: number; nextCheckpoint: number; savedCount: number };
  private crash?: string;
  constructor(
    private readonly directory: string,
    private readonly header: SessionHeader,
    private readonly cwd = process.cwd(),
    private readonly apiOrigin?: string,
    private readonly pendingEngineAgent = false,
  ) {}

  append(event: SessionEvent): void {
    const original = JSON.stringify(event);
    const originalBytes = Buffer.byteLength(original);
    this.eventCount++;
    this.eventBytes += originalBytes;
    if (this.summary) {
      if (event.type === 'crash') this.crash = original;
      // Normal completion and a captured crash flush exact counts. A killed process
      // can recover the last snapshot without foreground disk I/O on every event.
      if (event.type === 'crash' || performance.now() >= this.summary.nextCheckpoint) this.checkpointSummary();
      return;
    }
    const emptyBytes = this.envelopeBytes();
    if (event.type === 'crash') {
      this.crash =
        originalBytes <= MAX_BATCH_BYTES - emptyBytes ? original : shrinkCrash(event, MAX_BATCH_BYTES - emptyBytes);
    }
    const newBatch =
      !this.active || this.batchCount === MAX_BATCH_EVENTS || this.batchBytes + 1 + originalBytes > MAX_BATCH_BYTES;
    this.sessionBytes += originalBytes + (newBatch ? emptyBytes : 1);
    if (this.sessionBytes > MAX_SESSION_BYTES) {
      const path = this.active ? this.active.replace(/\.open$/, '.summary') : this.newPath('summary');
      this.summary = { path, eventId: randomUUID(), offsetMs: event.offsetMs, nextCheckpoint: 0, savedCount: 0 };
      try {
        // Establish the discard decision before replacing the details with the marker.
        if (this.active) renameSync(this.active, path);
        this.checkpointSummary();
      } finally {
        for (const name of list(this.directory)) {
          if (name.startsWith(this.header.sessionId + '.') && name.endsWith('.open'))
            discard(join(this.directory, name));
        }
        this.active = undefined;
      }
      return;
    }
    const json =
      originalBytes <= MAX_BATCH_BYTES - emptyBytes ? original : event.type === 'crash' ? this.crash : undefined;
    if (json === undefined) return;
    if (newBatch) {
      this.active = this.newPath('open');
      writeFileSync(this.active, this.journalHeader(), { flag: 'wx', mode: 0o600 });
      this.batchCount = 0;
      this.batchBytes = emptyBytes;
    }
    appendFileSync(this.active!, json + '\n');
    this.batchBytes += Buffer.byteLength(json) + (this.batchCount ? 1 : 0);
    this.batchCount++;
  }

  private newPath(extension: string): string {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    return join(this.directory, this.header.sessionId + '.' + randomUUID() + '.' + extension);
  }

  private journalHeader(): string {
    return (
      JSON.stringify({
        cwd: this.cwd,
        apiOrigin: this.apiOrigin,
        header: this.header,
        ...(this.pendingEngineAgent && { pendingEngineAgent: true }),
      }) + '\n'
    );
  }

  private envelopeBytes(): number {
    return (
      Buffer.byteLength(JSON.stringify({ ...this.header, events: [] })) +
      (this.pendingEngineAgent ? ENGINE_AGENT_RESERVE : 0)
    );
  }

  private checkpointSummary(): void {
    const summary = this.summary!;
    summary.nextCheckpoint = performance.now() + SUMMARY_CHECKPOINT_MS;
    if (summary.savedCount === this.eventCount) return;
    const { path, eventId, offsetMs } = summary;
    const marker = JSON.stringify({
      type: 'session_size_reached',
      eventId,
      offsetMs,
      eventCount: this.eventCount,
      eventBytes: this.eventBytes,
    });
    const emptyBytes = this.envelopeBytes();
    const available = MAX_BATCH_BYTES - emptyBytes - Buffer.byteLength(marker) - 1;
    if (this.crash && Buffer.byteLength(this.crash) > available)
      this.crash = shrinkCrash(JSON.parse(this.crash), available);
    const tmp = path.replace(/\.summary$/, '.tmp');
    writeFileSync(tmp, this.journalHeader() + marker + '\n' + (this.crash ? this.crash + '\n' : ''), { mode: 0o600 });
    renameSync(tmp, path);
    summary.savedCount = this.eventCount;
  }

  private checkpoint(): void {
    if (this.summary) this.checkpointSummary();
  }

  handoff(senderPid: number): void {
    if (!this.active && !this.summary) return;
    this.checkpoint();
    const base = join(this.directory, this.header.sessionId + '.' + this.header.sessionId);
    writeFileSync(base + '.tmp', this.journalHeader(), { mode: 0o600 });
    renameSync(base + '.tmp', base + '.closed-' + senderPid);
  }

  seal(engineAgent?: string): void {
    this.checkpoint();
    publishSession(this.directory, this.header.sessionId, engineAgent);
    this.active = undefined;
  }

  discard(): void {
    for (const name of list(this.directory)) {
      if (name.startsWith(this.header.sessionId + '.')) discard(join(this.directory, name));
    }
  }
}

function readJournal(
  file: string,
):
  | { cwd: string; apiOrigin?: string; header: SessionHeader; lines: string[]; pendingEngineAgent: boolean }
  | undefined {
  // Allow local path metadata in addition to the bounded wire payload.
  if (lstatSync(file).size > MAX_BATCH_BYTES + MAX_BATCH_EVENTS + 128 * 1024) return undefined;
  const lines = readFileSync(file, 'utf8').split('\n');
  const saved = JSON.parse(lines.shift()!);
  if (
    typeof saved?.cwd !== 'string' ||
    !isAbsolute(saved.cwd) ||
    saved.header?.schemaVersion !== 1 ||
    !saved.header.context ||
    typeof saved.header.context !== 'object'
  )
    return undefined;
  // An abruptly interrupted append may leave an incomplete final line.
  lines.pop();
  return {
    cwd: saved.cwd,
    apiOrigin: saved.apiOrigin,
    header: saved.header,
    lines,
    pendingEngineAgent: saved.pendingEngineAgent === true,
  };
}

export function readBatch(
  file: string,
  enabled?: (cwd: string) => boolean,
  apiOrigin?: string,
): SessionBatch | undefined {
  const journal = readJournal(file);
  if (
    !journal ||
    (enabled && !enabled(journal.cwd)) ||
    (apiOrigin && journal.apiOrigin && apiOrigin !== journal.apiOrigin)
  )
    return undefined;
  const { header, lines } = journal;
  if (lines.length === 0 || lines.length > MAX_BATCH_EVENTS) return undefined;
  const body = { ...header, events: lines.map((line) => JSON.parse(line) as SessionEvent) };
  return Buffer.byteLength(JSON.stringify(body)) <= MAX_BATCH_BYTES ? body : undefined;
}
