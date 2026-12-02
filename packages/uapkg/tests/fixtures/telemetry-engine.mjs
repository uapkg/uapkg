// This entry is a cross-repository test fixture. Neither the npm package nor a
// standalone release ships it. The foreground and detached child execute the
// same built CLI and sender used in production.
const origin = new URL(process.env.UAPKG_TEST_TELEMETRY_LOOPBACK);
if (
  origin.protocol !== 'http:' ||
  origin.hostname !== '127.0.0.1' ||
  origin.username ||
  origin.password ||
  origin.pathname !== '/' ||
  origin.search ||
  origin.hash
)
  throw new Error('Expected a loopback test origin.');
const send = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const target = new URL(input instanceof Request ? input.url : input);
  // Ink's Yoga runtime decodes its bundled WASM through a data: URL.
  if (target.protocol === 'data:') return send(input, options);
  if (
    !['https://api.uapkg.dev', 'https://api-dev.uapkg.dev'].includes(target.origin) ||
    target.pathname !== '/v1/telemetry/sessions' ||
    target.search ||
    options?.method !== 'POST'
  )
    throw new Error('Unexpected outbound request in local telemetry test.');
  return send(new URL(target.pathname, origin), options);
};
if (process.env.UAPKG_TEST_INTERRUPT_OUTPUT && process.argv[2] !== '--internal-session-sender') {
  const write = process.stdout.write.bind(process.stdout);
  let first = true;
  process.stdout.write = (...args) => {
    if (first) {
      first = false;
      if (process.env.UAPKG_TEST_INTERRUPT_OUTPUT === 'kill') process.kill(process.pid, 'SIGKILL');
      throw new Error('Synthetic CLI failure at output');
    }
    return write(...args);
  };
}
const workload = process.env.UAPKG_TEST_SESSION_WORKLOAD;
if (process.argv[2] === '--internal-engine-discovery' && process.env.UAPKG_TEST_STALL_DISCOVERY) {
  // Hold this helper open until the real sender enforces its deadline.
  await new Promise((resolve) => setTimeout(resolve, 30_000));
} else if (workload && process.argv[2] !== '--internal-engine-discovery') {
  // Drive the released library entry points with more events than a version command produces.
  if (!['split', 'summary', 'summary-crash'].includes(workload)) throw new Error('Unknown test workload');
  const { resolveActiveUapkgProfileRoot } = await import('@uapkg/common');
  const { createClientInvocation } = await import('@uapkg/client');
  const { collectEngineAgent, runSessionSender, startSession } = await import('@uapkg/session');
  const profileRoot = resolveActiveUapkgProfileRoot();
  const apiOrigin = 'https://api.uapkg.dev';
  const enabled = () => true;
  if (process.argv[2] === '--internal-session-sender') {
    const cwd = process.env.UAPKG_INTERNAL_SESSION_CWD;
    await runSessionSender(process.argv[3], {
      profileRoot,
      apiOrigin,
      cwd,
      enabled,
      collectEngineAgent: (signal) => collectEngineAgent(cwd, process.execPath, [process.argv[1]], signal),
    });
  } else {
    const client = await createClientInvocation({
      command: 'install',
      cliVersion: '1.8.0',
      distributionChannel: 'npm',
      profileRoot,
    });
    const session = startSession(client, {
      profileRoot,
      apiOrigin,
      executable: process.execPath,
      engineArgs: [process.argv[1]],
      enabled,
    });
    const count = workload === 'split' ? 600 : 1800;
    for (let i = 0; i < count; i++) session.timing('dependencies.resolve', i);
    if (workload === 'summary-crash') {
      const error = new Error('Synthetic oversized session crash');
      error.name = 'LongErrorName'.repeat(12);
      session.crash(error);
    } else session.complete(0);
  }
} else {
  await import('../../dist/cli.js');
}
if (process.argv[2] === '--internal-session-sender' && process.env.UAPKG_TEST_SENDER_MARKERS) {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await writeFile(join(process.env.UAPKG_TEST_SENDER_MARKERS, process.argv[3]), process.cwd());
}
