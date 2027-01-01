import { spawnSync } from 'node:child_process';

export const fixtureVersions = { Node: 'v22.0.1', npm: '11.2.3', pnpm: '10.6.4', Git: '2.39.3' };
const timeoutValue = 'unavailable (timed out)';
const toolVersion = /^v?\d+(?:\.\d+){1,3}(?:\.windows\.\d+|[-+][0-9A-Za-z.-]+)?$/;
type Scenario = 'host' | 'empty' | 'controlled' | 'timeout';
interface Expectations {
  scenario: Scenario;
  cliPath: string;
  secret: string;
  development?: { launcherPath: string; version: string };
}
interface Output {
  stdout: string;
  stderr: string;
}

function inspect(output: Output, expected: Expectations) {
  const { scenario, development } = expected;
  const wanted = scenario === 'timeout' ? 'partial' : 'available';
  // Only fixed labels and allowlisted values may be included in a failure or retry log.
  if (output.stdout.includes(expected.secret) || output.stderr.includes(expected.secret))
    return { problem: 'exposed a private environment value', state: 'redacted', timedOut: [], retryable: false };
  const lines = output.stdout.split(/\r?\n/).map((line) => line.trim());
  const field = (name: string) => {
    const prefix = name + ':';
    const values = lines.filter((line) => line.startsWith(prefix));
    return values.length === 1 ? values[0]!.slice(prefix.length).trim() : undefined;
  };
  const raw = field('Environment collection');
  const state = raw === 'available' || raw === 'partial' || raw === 'unavailable' ? raw : 'invalid';
  const timedOut = Object.keys(fixtureVersions).filter((tool) => field(tool) === timeoutValue);
  const fail = (problem: string) => ({ problem, state, timedOut, retryable: false });
  if (
    !['UAPKG debug information', 'System:', 'Tools on PATH:'].every(
      (heading) => lines.filter((line) => line === heading).length === 1,
    )
  )
    return fail('could not collect environment information (missing or duplicate section)');
  for (const name of ['OS', 'CPU', 'Memory']) {
    if (!field(name) || field(name) === 'unavailable') return fail('could not collect environment field ' + name);
  }
  if (field('CLI path') !== expected.cliPath) return fail('did not report the executing CLI location');
  if (development) {
    const fields = {
      Profile: 'development',
      'Launcher context': 'available',
      'Launcher path': development.launcherPath,
      'Installation owner': 'development',
      'Global CLI version': 'latest',
      'Project CLI pin': '999.0.0',
      'Selected CLI version': development.version,
      'Selection reason': 'development',
      'Engine kind': 'development',
      Offline: 'yes',
    };
    for (const [key, value] of Object.entries(fields)) {
      if (field(key) !== value) return fail('unexpected development field ' + key);
    }
  }
  if (lines.some((line) => line.startsWith('Collection failure:'))) {
    const failure = field('Collection failure');
    const known = [
      'Windows FFI unavailable',
      'Windows job setup failed',
      'Collector startup timed out',
      'Windows probe cleanup unconfirmed',
    ];
    return fail(
      'could not collect environment information' + (failure && known.includes(failure) ? ' (' + failure + ')' : ''),
    );
  }
  if (state !== wanted && !(scenario === 'host' && state === 'partial'))
    return fail('could not collect environment information');
  for (const [tool, version] of Object.entries(fixtureVersions)) {
    const value = field(tool);
    if (scenario === 'host') {
      if (value === timeoutValue && state === 'partial') continue;
      if (!value || (value !== 'Not Found' && (value.length > 120 || !toolVersion.test(value))))
        return fail('invalid or unavailable tool ' + tool);
    } else {
      const exact =
        scenario === 'empty' ? 'Not Found' : scenario === 'timeout' && tool === 'npm' ? timeoutValue : version;
      if (value !== exact) return fail('unexpected tool result for ' + tool);
    }
  }
  if (scenario === 'host' && state === 'partial') {
    return {
      problem: 'could not collect environment information',
      state,
      timedOut,
      retryable: timedOut.length > 0 && timedOut.length < Object.keys(fixtureVersions).length,
    };
  }
  return { problem: undefined, state, timedOut, retryable: false };
}

interface Invocation extends Expectations {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
}

function invoke(options: Invocation) {
  return spawnSync(options.executable, options.args, {
    cwd: options.cwd,
    env: { ...options.env, ENVINFO_DEBUG: 'trace', UAPKG_RELEASE_SMOKE_SECRET: options.secret },
    encoding: 'utf8',
    timeout: options.timeout,
    windowsHide: true,
  });
}

const defaults = {
  invoke,
  wait: (ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  log: (line: string) => console.info(line),
};

/** A host timeout may earn a second attempt. Only a complete report passes the host check. */
export function runDiagnosticSmoke(
  options: Omit<Invocation, 'secret'>,
  actions: {
    invoke: (options: Invocation) => Output & { status: number | null; error?: Error };
    wait: (ms: number) => void;
    log: (line: string) => void;
  } = defaults,
) {
  const request = { ...options, secret: 'uapkg-release-smoke-private-environment-value' };
  const attempts = request.scenario === 'host' ? 2 : 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const start = performance.now();
    const output = actions.invoke(request);
    const label = `[diagnostics] scenario=${request.scenario} attempt=${attempt}/${attempts} elapsedMs=${Math.round(performance.now() - start)}`;
    if (output.error || output.status !== 0)
      throw new Error(`${label} process failed (exit=${output.status ?? 'none'})`);
    const report = inspect(output, request);
    const detail = `${label} expected=${request.scenario === 'timeout' ? 'partial' : 'available'} actual=${report.state} timedOut=${report.timedOut.join(',') || 'none'}`;
    if (!report.problem) {
      actions.log(detail + ' passed');
      return;
    }
    if (!report.retryable || attempt === attempts) throw new Error(detail + ' ' + report.problem);
    actions.log(detail + ' retrying after 2000ms');
    actions.wait(2_000);
  }
}
