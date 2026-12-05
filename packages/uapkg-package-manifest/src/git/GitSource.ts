import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveActiveUapkgProfileRoot } from '@uapkg/common';
import { PluginManifestSchema, type PluginManifest } from '@uapkg/package-manifest-schema';

export interface GitSource {
  readonly url: string;
  readonly branch?: string;
  readonly subdirectory?: string;
  /** Exact commit from a lockfile, or a user-requested commit. */
  readonly commit?: string;
}

export interface GitSourceOptions {
  readonly cacheRoot?: string;
  /** Expected digest from the lockfile, if one exists. */
  readonly expectedIntegrity?: string;
}

export interface GitSourceSnapshot {
  readonly commit: string;
  readonly snapshotDir: string;
  readonly integrity: string;
  readonly descriptorName: string;
  readonly manifest?: PluginManifest;
}

const pointerHeader = 'version https://git-lfs.github.com/spec/v1\n';

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return true;
  }
  return false;
}

function validateSource(source: GitSource): void {
  if (source.url.startsWith('-') || hasControlOrSpace(source.url)) throw new Error('Invalid Git URL.');
  if (!/^[A-Za-z0-9._-]+@(?!-)[A-Za-z0-9.-]+:[^:]+$/.test(source.url)) {
    let url: URL;
    try {
      url = new URL(source.url);
    } catch {
      throw new Error('Git source must be an HTTPS, SSH, or Git URL.');
    }
    if (
      !['https:', 'ssh:', 'git:'].includes(url.protocol) ||
      !url.hostname ||
      url.hostname.startsWith('-') ||
      url.password ||
      (url.protocol !== 'ssh:' && url.username) ||
      url.search ||
      url.hash
    )
      throw new Error('Git source must be an HTTPS, SSH, or Git URL without credentials, query, or fragment.');
  }
  if (source.branch && (source.branch.startsWith('-') || hasControlOrSpace(source.branch)))
    throw new Error('Invalid Git branch.');
  if (source.commit && !/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(source.commit))
    throw new Error('Git commit must be a full commit ID.');
  if (source.subdirectory) {
    const path = source.subdirectory;
    if (
      isAbsolute(path) ||
      path.includes('\\') ||
      path.includes(':') ||
      path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
    )
      throw new Error('Git subdirectory must be a safe, repository-relative path.');
  }
}

async function git(args: readonly string[], cwd?: string): Promise<string> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(
      'git',
      [
        '-c',
        'protocol.file.allow=never',
        '-c',
        'protocol.ext.allow=never',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.eol=lf',
        ...args,
      ],
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_LFS_SKIP_SMUDGE: '1',
          GIT_ALLOW_PROTOCOL: 'https:ssh:git',
          ...(process.env.CI || !process.stdin.isTTY ? { GCM_INTERACTIVE: 'Never' } : {}),
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    // Remote errors and submodule URLs can contain credentials; do not expose them in diagnostics.
    child.stderr.resume();
    child.on('error', () => reject(new Error('Unable to run Git. Install Git and ensure it is on PATH.')));
    child.on('close', (code) => {
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error(`Git ${args[0]} failed. Check the repository, revision, network, and credentials.`));
    });
  });
}

/** Walk only regular files. Reject links rather than copying content outside the checkout. */
async function files(root: string, allowGitMetadata = false): Promise<string[]> {
  const result: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    )) {
      if (entry.name.toLowerCase() === '.git') {
        if (allowGitMetadata) continue;
        throw new Error('Git package snapshot contains Git metadata.');
      }
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Git package contains an unsupported symbolic link: ${path}`);
      if (entry.isDirectory()) await walk(absolute, path);
      else if (entry.isFile()) result.push(path);
      else throw new Error(`Git package contains an unsupported file: ${path}`);
    }
  }
  await walk(root, '');
  return result;
}

export async function gitSnapshotIntegrity(root: string): Promise<string> {
  const hash = createHash('sha256');
  for (const path of await files(root)) {
    const stat = await lstat(join(root, ...path.split('/')));
    hash.update(`${Buffer.byteLength(path)}:${path}:${stat.size}:`);
    for await (const chunk of createReadStream(join(root, ...path.split('/')))) hash.update(chunk as Buffer);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

async function inspect(snapshotDir: string, commit: string, expectedIntegrity?: string): Promise<GitSourceSnapshot> {
  const paths = await files(snapshotDir);
  const descriptors = paths.filter((path) => !path.includes('/') && path.toLowerCase().endsWith('.uplugin'));
  if (descriptors.length !== 1) throw new Error('Git plugin must contain exactly one .uplugin file at its root.');
  for (const path of paths) {
    const file = join(snapshotDir, ...path.split('/'));
    const stat = await lstat(file);
    if (stat.size <= 1024) {
      const contents = await readFile(file);
      if (contents.toString('utf8').replace(/\r\n/g, '\n').startsWith(pointerHeader))
        throw new Error(`Git LFS content is missing for ${path}; install Git LFS and check access to its objects.`);
    }
  }
  let manifest: PluginManifest | undefined;
  if (paths.includes('uapkg.json')) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(snapshotDir, 'uapkg.json'), 'utf8'));
    } catch {
      throw new Error('Git plugin has an invalid uapkg.json.');
    }
    const parsed = PluginManifestSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Git plugin has an invalid uapkg.json: ${parsed.error.message}`);
    manifest = parsed.data;
  }
  const integrity = await gitSnapshotIntegrity(snapshotDir);
  if (expectedIntegrity && integrity !== expectedIntegrity)
    throw new Error('Git package snapshot failed integrity verification.');
  return {
    commit,
    snapshotDir,
    integrity,
    descriptorName: basename(descriptors[0]!).replace(/\.uplugin$/i, ''),
    ...(manifest ? { manifest } : {}),
  };
}

/** Initialize only gitlinks intersecting the selected plugin; recurse using each recorded gitlink commit. */
async function checkoutSubmodules(repo: string, selection: string): Promise<string[]> {
  const repos = [repo];
  const entries = (await git(['ls-files', '--stage', '-z'], repo)).split('\0');
  for (const entry of entries) {
    const match = /^160000 [a-f0-9]+ \d\t(.+)$/i.exec(entry);
    if (!match) continue;
    const path = match[1]!;
    if (selection && path !== selection && !path.startsWith(`${selection}/`) && !selection.startsWith(`${path}/`))
      continue;
    await git(['submodule', 'update', '--init', '--', path], repo);
    const subrepo = join(repo, ...path.split('/'));
    try {
      await lstat(join(subrepo, '.git'));
    } catch {
      continue;
    } // update=none may intentionally skip this gitlink.
    const nested = selection.startsWith(`${path}/`) ? selection.slice(path.length + 1) : '';
    repos.push(...(await checkoutSubmodules(subrepo, nested)));
  }
  return repos;
}

function cacheKey(source: GitSource, commit: string): string {
  return createHash('sha256')
    .update(JSON.stringify([source.url, commit.toLowerCase(), source.subdirectory ?? '']))
    .digest('hex');
}

async function resolveCommit(source: GitSource): Promise<string> {
  if (source.commit) return source.commit.toLowerCase();
  const ref = source.branch ? `refs/heads/${source.branch}` : 'HEAD';
  let output: string;
  try {
    output = await git(['ls-remote', '--exit-code', '--', source.url, ref]);
  } catch {
    throw new Error(
      'Git branch or default branch could not be resolved. Check the repository, network, and credentials.',
    );
  }
  for (const line of output.split('\n')) {
    const [commit, name] = line.split('\t');
    if (name === ref && commit && /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(commit)) return commit.toLowerCase();
  }
  throw new Error('Git branch or default branch could not be resolved.');
}

/** Resolve a Git source to a verified, Git-free content snapshot in a managed cache. */
export async function acquireGitSource(source: GitSource, options: GitSourceOptions = {}): Promise<GitSourceSnapshot> {
  validateSource(source);
  const cacheRoot = resolve(options.cacheRoot ?? join(resolveActiveUapkgProfileRoot(), 'cache', 'git'));
  if (source.branch) {
    try {
      await git(['check-ref-format', `refs/heads/${source.branch}`]);
    } catch {
      throw new Error('Invalid Git branch.');
    }
  }
  await mkdir(cacheRoot, { recursive: true });
  const resolvedCommit = await resolveCommit(source);
  {
    const key = cacheKey(source, resolvedCommit);
    const directory = join(cacheRoot, key);
    let cached: GitSourceSnapshot | undefined;
    let entryExists = false;
    try {
      await lstat(directory);
      entryExists = true;
      const recorded = (await readFile(join(directory, 'integrity'), 'utf8')).trim();
      cached = await inspect(join(directory, 'snapshot'), resolvedCommit, recorded);
    } catch {
      // A damaged entry must not prevent a subsequent clean fetch from publishing.
      // Do not quarantine a cache miss: another fetch may publish it meanwhile.
      if (entryExists) {
        const quarantine = join(cacheRoot, `.damaged-${key}-${randomUUID()}`);
        try {
          await rename(directory, quarantine);
          await rm(quarantine, { recursive: true, force: true });
        } catch {
          /* Missing or concurrently removed. */
        }
      }
    }
    if (cached) {
      if (options.expectedIntegrity && options.expectedIntegrity !== cached.integrity)
        throw new Error('Git package snapshot failed integrity verification.');
      return cached;
    }
  }
  const temp = await mkdtemp(join(cacheRoot, '.fetch-'));
  try {
    const repo = join(temp, 'repo');
    try {
      await git(['clone', '--no-checkout', '--filter=blob:none', '--', source.url, repo]);
    } catch {
      throw new Error(
        `Git commit ${resolvedCommit} could not be fetched. Check the repository, network, and credentials.`,
      );
    }
    if (source.subdirectory) {
      try {
        await git(['sparse-checkout', 'set', '--', source.subdirectory], repo);
      } catch {
        // Some Git versions cannot sparsely select a path inside a submodule.
        await git(['config', '--local', 'core.sparseCheckout', 'false'], repo);
      }
    }
    let commit: string;
    try {
      commit = (await git(['rev-parse', '--verify', `${resolvedCommit}^{commit}`], repo)).toLowerCase();
    } catch {
      try {
        await git(['fetch', 'origin', resolvedCommit], repo);
        commit = (await git(['rev-parse', '--verify', `${resolvedCommit}^{commit}`], repo)).toLowerCase();
      } catch {
        throw new Error(
          `Git commit ${resolvedCommit} could not be fetched. Check the repository, network, and credentials.`,
        );
      }
    }
    if (resolvedCommit !== commit) throw new Error('Git resolved an unexpected commit.');
    await git(['checkout', '--detach', commit], repo);
    const repositories = await checkoutSubmodules(repo, source.subdirectory ?? '');
    const pluginRoot = source.subdirectory ? join(repo, ...source.subdirectory.split('/')) : repo;
    const relativeRoot = relative(repo, pluginRoot);
    if (relativeRoot.startsWith(`..${sep}`) || isAbsolute(relativeRoot))
      throw new Error('Git subdirectory escapes the checkout.');
    let component = repo;
    for (const part of (source.subdirectory ?? '').split('/').filter(Boolean)) {
      component = join(component, part);
      try {
        if ((await lstat(component)).isSymbolicLink()) throw new Error('Git plugin path contains a symbolic link.');
      } catch (error) {
        if (error instanceof Error && error.message === 'Git plugin path contains a symbolic link.') throw error;
        throw new Error('Git plugin subdirectory was not found.');
      }
    }
    try {
      if (!(await lstat(pluginRoot)).isDirectory()) throw new Error();
    } catch {
      throw new Error('Git plugin subdirectory was not found.');
    }
    const stage = join(temp, 'snapshot');
    // Check before copying so symlinks cannot escape the checkout.
    await files(pluginRoot, true);
    await cp(pluginRoot, stage, { recursive: true, filter: (path) => basename(path).toLowerCase() !== '.git' });
    try {
      await inspect(stage, commit);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('Git LFS content is missing')) throw error;
      for (const subrepo of repositories) {
        const target = relative(subrepo, pluginRoot).split(sep).join('/');
        const include = target && target !== '..' && !target.startsWith('../') ? `${target}/**` : '';
        try {
          // Configure only this disposable checkout, so LFS works without user-global setup.
          await git(['lfs', 'install', '--local', '--skip-repo'], subrepo);
          await git(['lfs', 'pull', ...(include ? [`--include=${include}`] : [])], subrepo);
        } catch {
          throw new Error(
            'Git LFS could not download plugin content. Install Git LFS and check access to its objects.',
          );
        }
      }
      await rm(stage, { recursive: true, force: true });
      await files(pluginRoot, true);
      await cp(pluginRoot, stage, { recursive: true, filter: (path) => basename(path).toLowerCase() !== '.git' });
    }
    const snapshot = await inspect(stage, commit, options.expectedIntegrity);
    const directory = join(cacheRoot, cacheKey(source, commit));
    await writeFile(join(temp, 'integrity'), snapshot.integrity);
    const ready = join(temp, 'ready');
    await mkdir(ready);
    await rename(stage, join(ready, 'snapshot'));
    await rename(join(temp, 'integrity'), join(ready, 'integrity'));
    try {
      await rename(ready, directory);
    } catch {
      // A concurrent fetch may have published this key. Verify before reusing it.
      try {
        return await inspect(join(directory, 'snapshot'), commit, snapshot.integrity);
      } catch {
        // Replace a damaged entry without exposing a partially written snapshot.
        const quarantine = join(cacheRoot, `.damaged-${cacheKey(source, commit)}-${randomUUID()}`);
        try {
          await rename(directory, quarantine);
          await rm(quarantine, { recursive: true, force: true });
          await rename(ready, directory);
        } catch {
          // Another writer may have replaced it first.
          return await inspect(join(directory, 'snapshot'), commit, snapshot.integrity);
        }
      }
    }
    return { ...snapshot, snapshotDir: join(directory, 'snapshot') };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
