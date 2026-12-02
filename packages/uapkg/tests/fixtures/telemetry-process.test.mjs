import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, mkdir, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// Run with node --test after building the CLI. All requests stay on loopback.
const engine = fileURLToPath(new URL('./telemetry-engine.mjs', import.meta.url));
async function harness(t, handle) {
  const home = await mkdtemp(join(tmpdir(), 'uapkg-telemetry-process-'));
  const markers = join(home, 'completed-senders');
  await mkdir(markers);
  const uploads = [];
  const server = createServer(async (req, response) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    uploads.push({ body: JSON.parse(Buffer.concat(chunks)), headers: req.headers, url: req.url, response });
    handle?.(response, uploads.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  return {
    home,
    uploads,
    async waitFor(count) {
      const deadline = Date.now() + 10_000;
      while (uploads.length < count && Date.now() < deadline) await delay(20);
      assert.ok(uploads.length >= count, 'expected ' + count + ' uploads, received ' + uploads.length);
    },
    async project(name) {
      const directory = join(home, name);
      await mkdir(directory);
      await writeFile(join(directory, 'uapkg.json'), JSON.stringify({ name, kind: 'project', version: '1.0.0' }));
      return directory;
    },
    async waitForSender(sessionId) {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const cwd = await readFile(join(markers, sessionId), 'utf8');
          if (cwd) return cwd;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await delay(20);
      }
      assert.fail('Detached sender did not finish the expected session');
    },
    async run(args, extra = {}, cwd = home) {
      const env = {
        ...process.env,
        USERPROFILE: home,
        HOME: home,
        UAPKG_TEST_TELEMETRY_LOOPBACK: origin,
        UAPKG_TEST_SENDER_MARKERS: markers,
      };
      delete env.UAPKG_NO_TELEMETRY;
      const child = spawn(process.execPath, [engine, ...args], {
        cwd,
        env: { ...env, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => {
        stdout += data;
      });
      child.stderr.on('data', (data) => {
        stderr += data;
      });
      const code = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
      });
      return { code, stdout, stderr };
    },
  };
}

test('last invocation exits before acknowledgment', { timeout: 20_000 }, async (t) => {
  const h = await harness(t);
  const run = await h.run(['--version']);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /\d+\.\d+\.\d+/u);
  await h.waitFor(1);
  const { body, headers, url, response } = h.uploads[0];
  assert.equal(url, '/v1/telemetry/sessions');
  assert.equal(headers['uapkg-session'], body.sessionId);
  assert.equal(body.context.command, 'version');
  assert.equal(body.context.engineAgent, 'discovery/project-not-found');
  assert.deepEqual(
    body.events.map((event) => event.type),
    ['timing', 'command.completed'],
  );
  assert.equal(body.events[1].exitCode, 0);
  assert.equal(headers.authorization, undefined);
  assert.equal(response.writableEnded, false);
  response.writeHead(204).end();
});

test('a non-install command reports the engine associated with its originating directory', async (t) => {
  const h = await harness(t, (response) => response.writeHead(204).end());
  const project = await h.project('sample');
  const nested = join(project, 'Source');
  const engine = join(h.home, 'sdk', 'Engine');
  await Promise.all([
    mkdir(nested),
    mkdir(join(engine, 'Build'), { recursive: true }),
    mkdir(join(engine, 'Binaries'), { recursive: true }),
    writeFile(join(project, 'Sample.uproject'), JSON.stringify({ EngineAssociation: '../sdk' })),
  ]);
  await writeFile(
    join(engine, 'Build', 'Build.version'),
    JSON.stringify({
      MajorVersion: 5,
      MinorVersion: 7,
      PatchVersion: 3,
      BranchName: 'Studio/Release + Win64',
    }),
  );
  assert.equal((await h.run(['--version'], {}, nested)).code, 0);
  await h.waitFor(1);
  assert.equal(h.uploads[0].body.context.engineAgent, '5.7.3/Studio/Release + Win64');
  assert.ok(h.uploads[0].body.events.every((event) => !('engineVersion' in event)));
});

test('a stalled helper reports a cutoff after the foreground exits', async (t) => {
  const h = await harness(t, (response) => response.writeHead(204).end());
  assert.equal((await h.run(['--version'], { UAPKG_TEST_STALL_DISCOVERY: '1' })).code, 0);
  assert.equal(h.uploads.length, 0);
  await h.waitFor(1);
  assert.equal(h.uploads[0].body.context.engineAgent, 'discovery/time-cutoff');
  await h.waitForSender(h.uploads[0].body.sessionId);
});

test('retries a lost response with identical IDs and emits independent concurrent sessions', async (t) => {
  const h = await harness(t, (res, n) => (n === 1 ? res.destroy() : res.writeHead(204).end()));
  const runs = await Promise.all([h.run(['--version']), h.run(['config', 'get', 'telemetry', '--global'])]);
  assert.deepEqual(
    runs.map((r) => r.code),
    [0, 0],
  );
  await h.waitFor(3);
  const original = h.uploads[0].body;
  const duplicate = h.uploads.slice(1).find((item) => item.body.sessionId === original.sessionId);
  assert.deepEqual(duplicate?.body, original);
  assert.equal(new Set(h.uploads.map((item) => item.body.sessionId)).size, 2);
  assert.equal(new Set(h.uploads.map((item) => item.body.installationId)).size, 1);
});

test('captures unexpected exceptions and partial hard exits independently from ordinary failures', async (t) => {
  const h = await harness(t, (res) => res.writeHead(204).end());
  const args = ['config', 'get', 'telemetry', '--global'];
  assert.equal((await h.run(args, { UAPKG_TEST_INTERRUPT_OUTPUT: 'crash' })).code, 1);
  await h.waitFor(1);
  const crash = h.uploads[0].body.events.find((e) => e.type === 'crash');
  assert.equal(h.uploads[0].body.context.engineAgent, 'discovery/project-not-found');
  assert.match(crash.stack, /Synthetic CLI failure at output/);
  assert.equal(
    h.uploads[0].body.events.some((e) => e.type === 'command.completed'),
    false,
  );
  assert.notEqual((await h.run(args, { UAPKG_TEST_INTERRUPT_OUTPUT: 'kill' })).code, 0);
  await h.waitFor(2);
  assert.deepEqual(
    h.uploads[1].body.events.map((e) => e.type),
    ['timing'],
  );
  const failure = await h.run(['config', 'set', 'notAConfigOption', 'false', '--global']);
  assert.equal(failure.code, 1);
  await h.waitFor(3);
  const final = h.uploads[2].body.events.at(-1);
  assert.equal(final.type, 'command.completed');
  assert.equal(final.outcome, 'failure');
  assert.match(final.diagnosticCode, /^[A-Z_]+$/);
});

test('either opt-out suppresses requests and global opt-out discards pending batches', async (t) => {
  const h = await harness(t, (res) => res.writeHead(204).end());
  assert.equal((await h.run(['--version'], { UAPKG_NO_TELEMETRY: '1' })).code, 0);
  assert.equal((await h.run(['config', 'set', 'telemetry', 'false', '--global'])).code, 0);
  // The generated build selects one of these two roots; enforce only the active global setting.
  const profile = (await readdir(h.home)).find((name) => name === '.uapkg-development' || name === '.uapkg');
  assert.ok(profile);
  const queue = join(h.home, profile, 'sessions', 'pending');
  await mkdir(queue, { recursive: true });
  await writeFile(
    join(queue, '00000000-0000-4000-8000-000000000000.11111111-1111-4111-8111-111111111111.ready'),
    'pending',
  );
  assert.equal((await h.run(['--version'])).code, 0);
  assert.deepEqual(await readdir(queue), []);
  await delay(300);
  assert.equal(h.uploads.length, 0);
});

test('the CLI can disable one project while another project in the same profile still reports', async (t) => {
  const h = await harness(t, (res) => res.writeHead(204).end());
  const disabled = await h.project('disabled-project');
  const enabled = await h.project('enabled-project');
  const run = async (cwd, args, env = {}) => {
    const result = await h.run(args, env, cwd);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  await run(disabled, ['config', 'set', 'telemetry', 'false']);
  assert.deepEqual(JSON.parse(await readFile(join(disabled, '.uapkg/config.json'), 'utf8')), { telemetry: false });
  assert.equal(JSON.parse(await run(disabled, ['config', 'get', 'telemetry'])), false);
  assert.equal(JSON.parse(await run(disabled, ['config', 'get', 'telemetry', '--global'])), null);
  await run(disabled, ['--version']);
  await run(enabled, ['--version'], { UAPKG_NO_TELEMETRY: '1' });
  assert.equal(h.uploads.length, 0);

  await run(enabled, ['--version']);
  await h.waitFor(1);
  await h.waitForSender(h.uploads[0].body.sessionId);
  assert.equal(h.uploads[0].body.context.command, 'version');
  await run(disabled, ['config', 'set', 'telemetry', 'true', '--local']);
  assert.equal(JSON.parse(await readFile(join(disabled, '.uapkg/config.json'), 'utf8')).telemetry, true);
  assert.equal(JSON.parse(await run(disabled, ['config', 'get', 'telemetry'])), true);
  await h.waitFor(2);
  await h.waitForSender(h.uploads[1].body.sessionId);
  assert.equal(h.uploads[1].body.context.command, 'config');

  await run(disabled, ['config', 'set', 'telemetry', 'false', '--global']);
  assert.equal(JSON.parse(await run(disabled, ['config', 'get', 'telemetry', '--local'])), true);
  assert.equal(JSON.parse(await run(disabled, ['config', 'get', 'telemetry'])), false);
  await run(disabled, ['--version']);
  await run(enabled, ['--version']);
  await delay(300);
  assert.equal(h.uploads.length, 2);
});

test('a detached sender rechecks the originating project before retrying a lost upload', async (t) => {
  const h = await harness(t);
  const project = await h.project('retry-project');
  const other = await h.project('other-project');
  const first = await h.run(['--version'], {}, project);
  assert.equal(first.code, 0, first.stderr);
  await h.waitFor(1);
  const { body, response } = h.uploads[0];
  // Simulate a config edit while the detached sender is awaiting its first response.
  // No second CLI process can clean up the queue or stop the retry on its behalf.
  await mkdir(join(project, '.uapkg'), { recursive: true });
  await writeFile(join(project, '.uapkg/config.json'), '{"telemetry":false}');
  response.destroy();
  const senderCwd = await h.waitForSender(body.sessionId);
  assert.notEqual(senderCwd, project, 'this test must exercise the detached working directory');
  assert.equal(h.uploads.length, 1, 'the sender retried a project that had opted out');

  assert.equal((await h.run(['--version'], {}, other)).code, 0);
  await h.waitFor(2);
  assert.notEqual(h.uploads[1].body.sessionId, body.sessionId);
  h.uploads[1].response.writeHead(204).end();
  await h.waitForSender(h.uploads[1].body.sessionId);
  assert.equal(h.uploads.length, 2);
});

test('a project opt-out preserves queued work from a sibling project', async (t) => {
  const h = await harness(t, (response, count) => {
    if (count <= 2) response.writeHead(503, { 'Retry-After': '600' }).end();
    else response.writeHead(204).end();
  });
  const a = await h.project('project-a');
  const b = await h.project('project-b');
  const c = await h.project('project-c');
  for (const [index, directory] of [a, b].entries()) {
    assert.equal((await h.run(['--version'], {}, directory)).code, 0);
    await h.waitFor(index + 1);
    await h.waitForSender(h.uploads[index].body.sessionId);
  }
  assert.equal((await h.run(['config', 'set', 'telemetry', 'false', '--local'], {}, a)).code, 0);
  const profile = (await readdir(h.home)).find((name) => name === '.uapkg-development' || name === '.uapkg');
  assert.ok(profile);
  const queue = join(h.home, profile, 'sessions', 'pending');
  const ready = (await readdir(queue)).filter((name) => name.endsWith('.ready'));
  assert.ok(ready.some((name) => name.startsWith(h.uploads[1].body.sessionId)));
  // Advance the retry eligibility timestamps without a ten-minute sleep.
  for (const name of ready) await utimes(join(queue, name), new Date(), new Date());
  assert.equal((await h.run(['--version'], {}, c)).code, 0);
  await h.waitFor(4);
  const replayed = h.uploads.slice(2).filter((upload) => upload.body.sessionId === h.uploads[1].body.sessionId);
  assert.equal(replayed.length, 1);
  assert.deepEqual(replayed[0].body, h.uploads[1].body);
  assert.equal(h.uploads.filter((upload) => upload.body.sessionId === h.uploads[0].body.sessionId).length, 1);
  const current = h.uploads.slice(2).find((upload) => upload.body.sessionId !== replayed[0].body.sessionId);
  await h.waitForSender(current.body.sessionId);
  assert.equal(h.uploads.length, 4);
  for (const { body } of h.uploads) {
    assert.equal(body.context.engineAgent, 'discovery/project-not-found');
    assert.doesNotMatch(JSON.stringify(body), /project-[abc]\b/u);
  }
});

test('a monthly 429 purges older retries and suppresses the sender across projects', async (t) => {
  const h = await harness(t, (response, count) => {
    if (count === 1) response.writeHead(503, { 'Retry-After': '600' }).end();
    else response.writeHead(429, { 'Retry-After': String(30 * 86400) }).end();
  });
  const a = await h.project('a');
  const b = await h.project('b');
  for (const [i, project] of [a, b].entries()) {
    const result = await h.run(['--version'], {}, project);
    assert.equal(result.code, 0, result.stderr);
    await h.waitFor(i + 1);
    await h.waitForSender(h.uploads[i].body.sessionId);
  }
  const profile = (await readdir(h.home)).find((name) => name === '.uapkg-development' || name === '.uapkg');
  assert.ok(profile);
  const sessions = join(h.home, profile, 'sessions');
  const queue = join(sessions, 'pending');
  assert.deepEqual(await readdir(queue), []);
  const origins = await readdir(join(sessions, 'cooldown'));
  assert.equal(origins.length, 1);
  assert.equal((await readdir(join(sessions, 'cooldown', origins[0]))).length, 1);
  await assert.rejects(readdir(join(h.home, profile, 'telemetry')), { code: 'ENOENT' });
  for (const project of [a, b]) {
    const result = await h.run(['--version'], {}, project);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.equal(h.uploads.length, 2);
  assert.deepEqual(await readdir(queue), []);
  assert.equal((await readdir(join(h.home, 'completed-senders'))).length, 2);
});

test('after Retry-After expires the next command sends only its own session', async (t) => {
  const h = await harness(t, (response, count) => {
    if (count === 1) response.writeHead(429, { 'Retry-After': '1' }).end();
    else response.writeHead(204).end();
  });
  assert.equal((await h.run(['--version'])).code, 0);
  await h.waitFor(1);
  await h.waitForSender(h.uploads[0].body.sessionId);
  await delay(1_050);
  assert.equal((await h.run(['--version'])).code, 0);
  await h.waitFor(2);
  await h.waitForSender(h.uploads[1].body.sessionId);
  assert.notEqual(h.uploads[0].body.sessionId, h.uploads[1].body.sessionId);
  assert.equal(h.uploads.length, 2);
});

test('a 429 on the first batch drops the unsent remainder of that session', async (t) => {
  const h = await harness(t, (response) => response.writeHead(429, { 'Retry-After': '600' }).end());
  assert.equal((await h.run([], { UAPKG_TEST_SESSION_WORKLOAD: 'split' })).code, 0);
  await h.waitFor(1);
  await h.waitForSender(h.uploads[0].body.sessionId);
  assert.equal(h.uploads.length, 1);
  assert.ok(h.uploads[0].body.events.length < 601);
  assert.ok(h.uploads[0].body.events.every((event) => event.type !== 'session_size_reached'));
});

test('oversized sessions send a single summary with their final counts and preserve a crash', async (t) => {
  const h = await harness(t, (response) => response.writeHead(204).end());
  for (const [i, workload] of ['summary', 'summary-crash'].entries()) {
    const result = await h.run([], { UAPKG_TEST_SESSION_WORKLOAD: workload });
    assert.equal(result.code, 0, result.stderr);
    await h.waitFor(i + 1);
    const { body } = h.uploads[i];
    await h.waitForSender(body.sessionId);
    assert.equal(h.uploads.length, i + 1);
    const summary = body.events.find((e) => e.type === 'session_size_reached');
    assert.equal(summary?.eventCount, 1801);
    assert.ok(summary.eventBytes > 95 * 1024);
    assert.equal(body.events.length, i + 1);
    if (workload === 'summary-crash') {
      assert.match(
        body.events.find((event) => event.type === 'crash')?.stack ?? '',
        /Synthetic oversized session crash/,
      );
    }
  }
});
