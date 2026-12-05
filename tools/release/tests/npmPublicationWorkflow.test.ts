import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const workflow = readFileSync(path.resolve(import.meta.dirname, '../../../.github/workflows/release.yml'), 'utf8');
const npmJob = workflow.split('\n  npm:\n')[1]!.split('\n  publish:\n')[0]!;
const verification = npmJob.split("      - name: Verify the published CLI tarball's integrity and SBOM\n")[1]!;
const shell = verification
  .split('        run: |\n')[1]!
  .split('\n      - ')[0]!
  .replace(/^          /gm, '');
const bashAvailable = spawnSync('bash', ['-c', 'command -v jq >/dev/null'], { encoding: 'utf8' }).status === 0;

function simulate(mode: string) {
  const setup = `
    export RUNNER_TEMP="$(mktemp -d)" PACKAGE='@uapkg/cli@1.9.1' MODE='${mode}'
    npm() {
      local op="$1" count=0 destination=''
      [[ "$*" == *--prefer-online* && "$*" == *--fetch-retries=0* && "$*" == *--fetch-timeout=10000* ]] || return 99
      [ ! -f "$RUNNER_TEMP/$op" ] || count=$(cat "$RUNNER_TEMP/$op")
      count=$((count + 1)); echo "$count" > "$RUNNER_TEMP/$op"
      if [ "$op" = view ]; then
        if [ "$MODE" = unavailable ] || { [ "$MODE" = delayed ] && [ "$count" -le 2 ]; }; then return 1; fi
        printf '"sha512-correct"\\n'
      else
        if [ "$MODE" = delayed ] && [ "$count" -le 2 ]; then return 1; fi
        while [ "$#" -gt 0 ]; do if [ "$1" = --pack-destination ]; then shift; destination="$1"; break; fi; shift; done
        : > "$destination/uapkg-cli-1.9.1.tgz"
        if [ "$MODE" = mismatch ]; then echo '[{"integrity":"sha512-wrong"}]'; else echo '[{"integrity":"sha512-correct"}]'; fi
      fi
    }
    sleep() { echo retry >> "$RUNNER_TEMP/sleep"; }
    vp() { echo called >> "$RUNNER_TEMP/verified"; [ "$MODE" != verify-fail ]; }
    ( set -eo pipefail
${shell}
    ); result=$?
    for key in view pack sleep verified; do
      if [ -f "$RUNNER_TEMP/$key" ]; then
        if [ "$key" = view ] || [ "$key" = pack ]; then count=$(cat "$RUNNER_TEMP/$key"); else count=$(wc -l < "$RUNNER_TEMP/$key"); fi
      else count=0; fi
      printf '%s=%s\\n' "$key" "$count"
    done
    rm -rf "$RUNNER_TEMP"
    exit "$result"
  `;
  return spawnSync('bash', [], { input: setup, encoding: 'utf8', timeout: 30_000 });
}

describe('npm release verification workflow', () => {
  it('verifies every current CLI release, including retries of an already published version', () => {
    expect(npmJob).toContain("needs.preflight.outputs.current == 'true'");
    expect(npmJob).not.toContain("if: steps.npm-cli.outputs.exists == 'false'");
    expect(verification).toContain('verifyReleaseNotices.ts npm');
  });

  it.skipIf(!bashAvailable)('retries delayed metadata and tarballs with fresh bounded requests', () => {
    const result = simulate('delayed');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('view=5\n');
    expect(result.stdout).toContain('pack=3\n');
    expect(result.stdout).toContain('sleep=4\n');
    expect(result.stdout).toContain('verified=1\n');
  });

  it.skipIf(!bashAvailable)('fails after a bounded ten-minute availability window', () => {
    const result = simulate('unavailable');
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('view=31\n');
    expect(result.stdout).toContain('sleep=30\n');
    expect(result.stdout).toContain('verified=0\n');
  });

  it.skipIf(!bashAvailable).each(['mismatch', 'verify-fail'])('fails closed on %s', (mode) => {
    const result = simulate(mode);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain(mode === 'mismatch' ? 'verified=0\n' : 'verified=1\n');
  });
});
