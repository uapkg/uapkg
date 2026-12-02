import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  BatchJournal,
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  MAX_SESSION_BYTES,
  pendingFiles,
  readBatch,
} from '../src/queue.ts';
import type { SessionEvent, SessionHeader } from '../src/types.ts';

const directories: string[] = [];
const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), 'uapkg-session-test-'));
  directories.push(directory);
  const header: SessionHeader = {
    schemaVersion: 1,
    installationId: randomUUID(),
    sessionId: randomUUID(),
    startedAt: new Date().toISOString(),
    context: {
      command: 'install',
      cliVersion: '1.0.0',
      distributionChannel: 'npm',
      nodeVersion: '26.0.0',
      platform: 'linux',
      osVersion: 'linux',
      arch: 'x64',
      ci: false,
    },
  };
  return { directory, header, journal: new BatchJournal(directory, header) };
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe('session journals', () => {
  it.each([false, true])(
    'recovers a closed session after its detached sender dies (partly frozen: %s)',
    (partlyFrozen) => {
      const { directory, header } = fixture();
      const journal = new BatchJournal(directory, header, directory, undefined, true);
      for (let i = 0; i < 2; i++) {
        journal.append({
          type: 'package.download',
          registryId: randomUUID(),
          package: 'a'.repeat(40_000),
          version: '1',
          eventId: randomUUID(),
          offsetMs: i,
        });
      }
      const senderPid = 41_036;
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      journal.handoff(senderPid);
      expect(pendingFiles(directory)).toEqual([]);
      if (partlyFrozen) {
        const file = join(
          directory,
          readdirSync(directory).find((name) => name.endsWith('.open'))!,
        );
        const [metadata, ...lines] = readFileSync(file, 'utf8').split('\n');
        const saved = JSON.parse(metadata!);
        delete saved.pendingEngineAgent;
        saved.header.context.engineAgent = '5.7.3/Studio';
        writeFileSync(file, [JSON.stringify(saved), ...lines].join('\n'));
      }
      kill.mockImplementation((pid) => {
        if (pid === senderPid) throw Object.assign(new Error('sender gone'), { code: 'ESRCH' });
        return true;
      });
      const ready = pendingFiles(directory);
      expect(ready).toHaveLength(2);
      expect(readdirSync(directory).every((name) => name.endsWith('.ready'))).toBe(true);
      expect(ready.map((file) => readBatch(file)!.context.engineAgent)).toEqual(
        Array(2).fill(partlyFrozen ? '5.7.3/Studio' : 'discovery/read-failed'),
      );
    },
  );

  it('publishes intact crash-recovery batches when the last journal header is torn', () => {
    const { directory, header } = fixture();
    const journal = new BatchJournal(directory, header, directory, undefined, true);
    journal.append({ type: 'timing', name: 'cli.startup', durationMs: 2, offsetMs: 2, eventId: randomUUID() });
    writeFileSync(join(directory, header.sessionId + '.' + randomUUID() + '.open'), '{"cw');
    const [file] = pendingFiles(directory, header.sessionId, undefined, '5.7.3/Studio');
    expect(readdirSync(directory)).toHaveLength(1);
    expect(readBatch(file!)!.context.engineAgent).toBe('5.7.3/Studio');
  });

  it('freezes one Unicode engine agent across private batches before making them eligible for retries', () => {
    const { directory, header } = fixture();
    const journal = new BatchJournal(directory, header, directory, undefined, true);
    const agent = '\u0001'.repeat(120) + '/5.7.3';
    for (let i = 0; i < 2; i++) {
      journal.append({
        type: 'package.download',
        registryId: randomUUID(),
        package: 'a'.repeat(40_000),
        version: '1',
        eventId: randomUUID(),
        offsetMs: i,
      });
    }
    journal.handoff(process.pid);
    expect(pendingFiles(directory)).toEqual([]);
    const ready = pendingFiles(directory, header.sessionId, undefined, agent);
    expect(ready).toHaveLength(2);
    for (const file of ready) {
      const batch = readBatch(file)!;
      expect(batch.context.engineAgent).toBe(agent);
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    }
    pendingFiles(directory, header.sessionId, undefined, 'discovery/read-failed');
    expect(readBatch(ready[0]!)!.context.engineAgent).toBe(agent);
  });

  it('recovers a crash summary with its engine agent inside the transport byte limit', () => {
    const { directory, header } = fixture();
    const journal = new BatchJournal(directory, header, directory, undefined, true);
    journal.append({
      type: 'crash',
      eventId: randomUUID(),
      offsetMs: 0,
      name: 'Error',
      message: 'failed',
      stack: '😀"'.repeat(60_000),
    });
    const agent = '\u0001'.repeat(127);
    const [file] = pendingFiles(directory, header.sessionId, undefined, agent);
    const batch = readBatch(file!)!;
    expect(batch.events.map((e) => e.type)).toEqual(['session_size_reached', 'crash']);
    expect(batch.context.engineAgent).toBe(agent);
    expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  });

  it('retains the original context on a legacy journal when a newer sender recovers it', () => {
    const { directory, header, journal } = fixture();
    journal.append({ type: 'timing', name: 'cli.startup', durationMs: 1, offsetMs: 1, eventId: randomUUID() });
    const [file] = pendingFiles(directory, header.sessionId, undefined, 'discovery/time-cutoff');
    expect(readBatch(file!)!.context).toEqual(header.context);
  });

  it('splits an invocation by complete UTF-8 envelope and retains all event IDs', () => {
    const { directory, journal, header } = fixture();
    const ids: string[] = [];
    for (let i = 0; i < 460; i++) {
      const eventId = randomUUID();
      ids.push(eventId);
      journal.append({
        eventId,
        offsetMs: i,
        type: 'package.download',
        registryId: randomUUID(),
        package: 'inventory',
        version: '1.0.0',
      });
    }
    expect(pendingFiles(directory)).toEqual([]);
    journal.seal();
    const batches = pendingFiles(directory).map((file) => readBatch(file)!);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.sessionId).toBe(header.sessionId);
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
      expect(batch.events.length).toBeLessThanOrEqual(MAX_BATCH_EVENTS);
    }
    expect(batches.flatMap((batch) => batch.events.map((e) => e.eventId)).sort()).toEqual(ids.sort());
  });
  it('recovers the summary and UTF-8-safe critical crash after a hard exit', () => {
    const { directory, header, journal } = fixture();
    const failure: SessionEvent = {
      eventId: randomUUID(),
      offsetMs: 3,
      type: 'crash',
      name: 'Error',
      message: 'exception',
      stack: '😀"'.repeat(50000),
    };
    journal.append(failure);
    expect(pendingFiles(directory, randomUUID())).toEqual([]);
    const [file] = pendingFiles(directory, header.sessionId);
    const body = readBatch(file!)!;
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(body.events).toHaveLength(2);
    expect(body.events[0]).toMatchObject({
      type: 'session_size_reached',
      eventCount: 1,
      eventBytes: Buffer.byteLength(JSON.stringify(failure)),
    });
    const crash = body.events[1]!;
    if (crash.type !== 'crash') throw new Error('expected crash');
    expect(crash.truncated).toBe(true);
    expect(Buffer.from(crash.stack!).toString('utf8')).toBe(crash.stack);
    expect(readdirSync(directory)).toHaveLength(1);
  });

  it('retains ordinary batches at exactly 95 KiB and replaces them one byte above the cutoff', () => {
    for (const extraByte of [0, 1]) {
      const { directory, journal, header } = fixture();
      const empty = Buffer.byteLength(JSON.stringify({ ...header, events: [] }));
      let rawBytes = 0;
      for (const size of [MAX_BATCH_BYTES, MAX_SESSION_BYTES - MAX_BATCH_BYTES + extraByte]) {
        const event: SessionEvent = {
          type: 'package.download',
          package: 'a',
          registryId: randomUUID(),
          version: '1',
          eventId: randomUUID(),
          offsetMs: 1,
        };
        event.package += 'b'.repeat(size - empty - Buffer.byteLength(JSON.stringify(event)));
        rawBytes += Buffer.byteLength(JSON.stringify(event));
        journal.append(event);
      }
      expect(readdirSync(directory).filter((name) => name.endsWith('.ready'))).toEqual([]);
      journal.seal();
      const batches = readdirSync(directory).map((name) => {
        expect(name).toMatch(/\.ready$/);
        return readBatch(join(directory, name))!;
      });
      if (!extraByte) {
        expect(batches).toHaveLength(2);
        expect(batches.reduce((sum, batch) => sum + Buffer.byteLength(JSON.stringify(batch)), 0)).toBe(
          MAX_SESSION_BYTES,
        );
      } else {
        expect(batches).toHaveLength(1);
        expect(batches[0]!.events).toEqual([
          expect.objectContaining({ type: 'session_size_reached', eventCount: 2, eventBytes: rawBytes }),
        ]);
      }
    }
  });

  it('keeps bounded disk usage while counting every later event, including the fatal event', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { directory, journal, header } = fixture();
    const event: SessionEvent = {
      type: 'package.download',
      package: 'inventory',
      registryId: randomUUID(),
      version: '1',
      eventId: randomUUID(),
      offsetMs: 7,
    };
    const count = 1500;
    for (let i = 0; i < count; i++) journal.append(event);
    expect(pendingFiles(directory, randomUUID())).toEqual([]);
    const files = readdirSync(directory);
    expect(files).toHaveLength(1);
    expect(statSync(join(directory, files[0]!)).size).toBeLessThan(2048);
    const snapshot = readBatch(join(directory, files[0]!))!.events[0]!;
    expect(snapshot.type).toBe('session_size_reached');
    if (snapshot.type === 'session_size_reached') expect(snapshot.eventCount).toBeLessThan(count);
    const crash: SessionEvent = {
      type: 'crash',
      eventId: randomUUID(),
      offsetMs: 99,
      name: 'Error',
      message: 'out of memory',
      stack: 'trace',
    };
    journal.append(crash);
    const [file] = pendingFiles(directory, header.sessionId);
    expect(readBatch(file!)!.events).toEqual([
      expect.objectContaining({
        type: 'session_size_reached',
        eventCount: count + 1,
        eventBytes: count * Buffer.byteLength(JSON.stringify(event)) + Buffer.byteLength(JSON.stringify(crash)),
      }),
      crash,
    ]);
  });

  it('flushes the final counters on graceful completion without rewriting the checkpoint for each event', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { directory, journal } = fixture();
    const event: SessionEvent = {
      type: 'package.download',
      eventId: randomUUID(),
      offsetMs: 1,
      registryId: randomUUID(),
      package: 'a'.repeat(400),
      version: '1',
    };
    for (let i = 0; i < 250; i++) journal.append(event);
    const file = join(directory, readdirSync(directory)[0]!);
    const snapshot = readFileSync(file);
    for (let i = 0; i < 250; i++) journal.append(event);
    expect(readFileSync(file)).toEqual(snapshot);
    journal.seal();
    expect(readBatch(pendingFiles(directory)[0]!)!.events).toEqual([
      expect.objectContaining({
        type: 'session_size_reached',
        eventCount: 500,
        eventBytes: 500 * Buffer.byteLength(JSON.stringify(event)),
      }),
    ]);
  });

  it('discards superseded detail files if a kill interrupts the first summary checkpoint', () => {
    const { directory, header, journal } = fixture();
    const event: SessionEvent = {
      type: 'package.download',
      eventId: randomUUID(),
      offsetMs: 1,
      registryId: randomUUID(),
      package: 'a'.repeat(35_000),
      version: '1',
    };
    journal.append(event);
    journal.append(event);
    const files = readdirSync(directory);
    expect(files).toHaveLength(2);
    const active = join(directory, files[1]!);
    renameSync(active, active.replace(/\.open$/, '.summary'));
    expect(pendingFiles(directory, header.sessionId)).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('makes a newly sealed batch eligible immediately and respects its retry deadline', () => {
    const { directory, journal } = fixture();
    journal.append({ type: 'timing', eventId: randomUUID(), offsetMs: 0, name: 'cli.startup', durationMs: 1 });
    const open = join(directory, readdirSync(directory)[0]!);
    const ready = open.replace(/\.open$/, '.ready');
    const now = Math.floor(Date.now() / 1000) * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const timestampSeconds = (now + 0.75) / 1000;
    utimesSync(open, timestampSeconds, timestampSeconds);

    journal.seal();
    expect(pendingFiles(directory)).toEqual([ready]);

    const retryAt = new Date(now + 1);
    utimesSync(ready, retryAt, retryAt);
    expect(pendingFiles(directory)).toEqual([]);
    clock.mockReturnValue(retryAt.getTime());
    expect(pendingFiles(directory)).toEqual([ready]);
  });

  it('caps deferred and eligible batches together without evicting a newer session, a live claim or another origin', () => {
    const { directory, header } = fixture();
    const now = Date.now();
    const origin = 'https://registry.example';
    function writeBatch(started: number, eligibility: number, apiOrigin = origin, state = 'ready') {
      const sessionId = randomUUID();
      const file = join(directory, sessionId + '.' + randomUUID() + '.' + state);
      const saved = {
        cwd: directory,
        apiOrigin,
        header: { ...header, sessionId, startedAt: new Date(started).toISOString() },
      };
      const event: SessionEvent = {
        type: 'timing',
        name: 'cli.startup',
        eventId: randomUUID(),
        offsetMs: 1,
        durationMs: 1,
      };
      writeFileSync(file, JSON.stringify(saved) + '\n' + JSON.stringify(event) + '\n');
      utimesSync(file, new Date(eligibility), new Date(eligibility));
      return file;
    }
    const deferred = Array.from({ length: 36 }, (_, i) => writeBatch(now - 60_000 + i, now + 3_600_000));
    const foreign = writeBatch(now - 80_000, now, 'https://other.example');
    const inFlight = writeBatch(now - 90_000, now, origin, 'busy');
    const fresh = writeBatch(now - 1000, now - 1000);
    expect(pendingFiles(directory, undefined, origin)).toEqual([fresh]);
    expect(
      readdirSync(directory)
        .map((name) => join(directory, name))
        .sort(),
    ).toEqual([...deferred.slice(5), fresh, foreign, inFlight].sort());
  });
});
