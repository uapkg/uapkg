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
await import('../../dist/cli.js');
if (process.argv[2] === '--internal-session-sender' && process.env.UAPKG_TEST_SENDER_MARKERS) {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await writeFile(join(process.env.UAPKG_TEST_SENDER_MARKERS, process.argv[3]), process.cwd());
}
