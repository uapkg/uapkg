import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { BatchJournal, MAX_BATCH_BYTES, MAX_BATCH_EVENTS, pendingFiles, readBatch } from '../src/queue.ts';
import type { SessionHeader } from '../src/types.ts';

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
  return { directory, header, journal: new BatchJournal(directory, header, () => {}) };
};
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe('session journals', () => {
  it('splits an invocation by complete UTF-8 envelope and retains all event IDs', () => {
    const { directory, journal, header } = fixture();
    const ids: string[] = [];
    for (let i = 0; i < 1203; i++) {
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
  it('recovers only the ended session and keeps complete UTF-8 characters in an oversized stack', () => {
    const { directory, header, journal } = fixture();
    journal.append({
      eventId: randomUUID(),
      offsetMs: 3,
      type: 'crash',
      name: 'Error',
      message: 'exception',
      stack: '😀"'.repeat(50000),
    });
    expect(pendingFiles(directory, randomUUID())).toEqual([]);
    const [file] = pendingFiles(directory, header.sessionId);
    const body = readBatch(file!)!;
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(body.events).toHaveLength(1);
    const crash = body.events[0]!;
    if (crash.type !== 'crash') throw new Error('expected crash');
    expect(crash.truncated).toBe(true);
    expect(Buffer.from(crash.stack!).toString('utf8')).toBe(crash.stack);
    expect(readdirSync(directory)).toHaveLength(1);
  });
});
