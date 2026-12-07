import { execFile, spawn } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function projectGitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // A Git hook can inherit another worktree or a temporary index.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_ATTR_SOURCE'])
    delete env[key];
  return env;
}

/** Count index entries below the install folder without walking the plugin or opening its files. */
export async function gitTrackedPluginFileCount(workspace: string, installPath: string): Promise<number> {
  const env = projectGitEnvironment();
  for (const key of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'])
    delete env[key];
  const options = { cwd: workspace, env, windowsHide: true };
  try {
    const { stdout } = await run(
      'git',
      ['config', '--type=bool', '--default=false', '--get', 'core.ignorecase'],
      options,
    );
    const magic = stdout.trim() === 'true' ? ':(glob,icase)' : ':(glob)';
    const folder = posix
      .normalize(installPath)
      .replace(/\/$/, '')
      .replace(/[[*?]/g, (char) => `[${char}]`);
    const child = spawn(
      'git',
      ['--no-optional-locks', 'ls-files', '--cached', '--deduplicate', '-z', '--', magic + folder + '/**'],
      {
        ...options,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return await new Promise<number>((resolve) => {
      let files = 0;
      child.stdout.on('data', (chunk: Buffer) => {
        for (const byte of chunk) if (byte === 0) files++;
      });
      child.once('error', () => resolve(0));
      child.once('close', (code) => resolve(code === 0 ? files : 0));
    });
  } catch {
    // A registry project can use local links even without Git or an accessible project index.
    return 0;
  }
}
