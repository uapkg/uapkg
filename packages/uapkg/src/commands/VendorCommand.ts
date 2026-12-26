import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { vendorSnapshot } from '@uapkg/installer';
import { DiagnosticBag } from '@uapkg/diagnostics';
import type { CompositionRoot } from '#cli/app/CompositionRoot.ts';
import { projectGitEnvironment } from '#cli/commands/ProjectGit.ts';

/** Null-delimited stdin keeps paths literal and avoids command-line length limits. */
function gitPaths(root: string, args: string[], paths: string[]) {
  return new Promise<string[] | undefined>((resolve) => {
    const child = spawn('git', ['--no-optional-locks', ...args, '-z', '--stdin'], {
      cwd: root,
      env: projectGitEnvironment(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    child.on('error', () => resolve(undefined));
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stdin.on('error', () => resolve(undefined));
    child.on('close', (code) =>
      resolve(code === 0 ? Buffer.concat(chunks).toString('utf8').split('\0').slice(0, -1) : undefined),
    );
    child.stdin.end(paths.join('\0') + '\0');
  });
}

async function checkGit(root: string, files: string[], byteExact: string[], bag: DiagnosticBag) {
  let ancestor = root;
  while (!existsSync(join(ancestor, '.git'))) {
    if (ancestor === dirname(ancestor)) return;
    ancestor = dirname(ancestor);
  }
  // Host integration ownership is shared project data. It is never a vendored package receipt.
  const ledger = '.uapkg/integration-ownership.json';
  const required = existsSync(join(root, ledger)) ? [...files, ledger] : files;
  const [ignored, attrs, autocrlf] = await Promise.all([
    gitPaths(root, ['check-ignore'], required),
    gitPaths(root, ['check-attr', 'text', 'eol', 'working-tree-encoding', 'filter'], byteExact),
    promisify(execFile)('git', ['config', '--get', 'core.autocrlf'], {
      cwd: root,
      env: projectGitEnvironment(),
      windowsHide: true,
    }).then(
      ({ stdout }) => /^(?:true|input|yes|on|1)$/i.test(stdout.trim()),
      () => false,
    ),
  ]);
  if (ignored?.length)
    bag.addWarning(
      'VENDOR_GIT_IGNORED',
      'Git ignores ' +
        ignored.length +
        ' required file(s), including ' +
        ignored.slice(0, 3).join(', ') +
        '. Adjust the project ignore rules before committing.',
      { paths: ignored },
    );
  if (!attrs) return;
  const risks = new Set<string>();
  for (let i = 0; i < attrs.length; i += 3) {
    const path = attrs[i]!,
      key = attrs[i + 1],
      value = attrs[i + 2];
    if (value === 'unset') continue;
    if (value !== 'unspecified' || (key === 'text' && autocrlf)) risks.add(path);
  }
  if (risks.size)
    bag.addWarning(
      'VENDOR_GIT_CONVERSION',
      'Git line endings, encodings or filters may change the bytes of ' +
        risks.size +
        ' required file(s), including ' +
        [...risks].slice(0, 3).join(', ') +
        '. Check filters and encoding rules and use -text for vendored sources and generated bindings.',
      { paths: [...risks] },
    );
}

export async function runVendor(
  root: CompositionRoot,
  mode: 'publish' | 'verify' | 'patch',
  bag: DiagnosticBag,
  index = false,
) {
  const summary = await vendorSnapshot(root.cwd, {
    mode,
    index,
    indexing: (index || mode === 'patch') && root.config.get('install.shardIndexing') !== false,
    diagnostic: (item) => bag.add(item),
    warn: (message) => bag.addWarning('SHARD_INDEX_UNAVAILABLE', message, {}),
  });
  await checkGit(root.cwd, summary.files, summary.byteExact, bag);
  return { plugins: summary.plugins, shards: summary.shards, files: summary.files.length };
}

export async function refreshPatchVendor(root: CompositionRoot) {
  const bag = new DiagnosticBag();
  try {
    await runVendor(root, 'patch', bag);
  } catch (error) {
    throw new Error(
      'The patch change was saved. Resolve the vendor inventory error and run "uapkg install". ' +
        (error instanceof Error ? error.message : String(error)),
      { cause: error },
    );
  }
  return ['', 'Updated .uapkg/vendor.json.', ...bag.all().map((d) => d.message)].join('\n');
}

export async function verifyVendorCommand(root: CompositionRoot, options: { index: boolean; outputFormat: string }) {
  const bag = new DiagnosticBag();
  try {
    const summary = await runVendor(root, 'verify', bag, options.index);
    if (options.outputFormat === 'json') {
      root.json.emit({
        status: 'ok',
        command: 'vendor',
        data: { action: 'verify', ...summary },
        diagnostics: bag.all(),
      });
    } else {
      root.diagnostics.reportAll(bag.all());
      process.stdout.write(
        'Verified vendored project (' + summary.plugins + ' plugins, ' + summary.shards + ' shards).\n',
      );
    }
    return 0;
  } catch (error) {
    bag.addError('VENDOR_VERIFY_FAILED', error instanceof Error ? error.message : String(error), {});
    if (options.outputFormat === 'json') root.json.emitError('vendor', bag.all());
    else root.diagnostics.reportAll(bag.all());
    return 1;
  }
}
