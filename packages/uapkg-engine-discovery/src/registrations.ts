import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readText, record } from '#discovery/files.ts';

type Installations = Map<string, string>;

function key(id: string): string {
  const guid = /^\{([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\}$/iu.exec(id);
  return (guid?.[1] ?? id).toLowerCase();
}

export function parseInstallIni(text: string, platform: NodeJS.Platform): Installations {
  const installations: Installations = new Map();
  let inSection = false;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inSection = line.toLowerCase() === '[installations]';
      continue;
    }
    if (!inSection || /^[;#]/u.test(line)) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const id = line.slice(0, equals).trim();
    const root = line
      .slice(equals + 1)
      .trim()
      .replace(/^"(.*)"$/u, '$1');
    if (!id || !root) continue;
    installations.set(key(id), root);
    if (platform === 'linux' && id.startsWith('UE_')) installations.set(key(id.slice(3)), root);
  }
  return installations;
}

export function parseLauncherManifest(text: string): Installations {
  const data: unknown = JSON.parse(text);
  if (!record(data) || !Array.isArray(data.InstallationList)) throw new Error('Invalid launcher manifest');
  const installations: Installations = new Map();
  for (const entry of data.InstallationList) {
    if (
      record(entry) &&
      typeof entry.AppName === 'string' &&
      entry.AppName.startsWith('UE_') &&
      typeof entry.InstallLocation === 'string' &&
      entry.InstallLocation
    ) {
      installations.set(key(entry.AppName.slice(3)), entry.InstallLocation);
    }
  }
  return installations;
}

async function launcher(settings: string): Promise<Installations> {
  const manifest = await readText(join(settings, 'UnrealEngineLauncher', 'LauncherInstalled.dat'));
  return manifest === undefined ? new Map() : parseLauncherManifest(manifest);
}

async function installIni(settings: string): Promise<Installations> {
  const content = await readText(join(settings, 'UnrealEngine', 'Install.ini'));
  return parseInstallIni(content ?? '', process.platform);
}

// A fixed command reads the registry through .NET, preserving Unicode names and values. No project data is executable.
const registryScript = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  // Bound the read inside PowerShell too, since a detached sender can terminate the calling Node process.
  "$reader = [PowerShell]::Create().AddScript(@'",
  "$ErrorActionPreference = 'Stop'",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('SOFTWARE\\Epic Games\\Unreal Engine\\Builds', $false)",
  '$rows = @(if ($null -ne $key) { try { foreach ($id in $key.GetValueNames()) { [PSCustomObject]@{ id=$id; root=$key.GetValue($id) } } } finally { $key.Dispose() } })',
  'ConvertTo-Json -InputObject $rows -Compress',
  "'@)",
  '$pending = $reader.BeginInvoke()',
  '$waitMs = 3000',
  '$deadline = 0L',
  'if ([long]::TryParse($env:UAPKG_INTERNAL_ENGINE_DEADLINE, [ref]$deadline)) {',
  '  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
  '  if ($deadline -le $now) { [Environment]::Exit(1) }',
  '  if ($deadline -lt ($now + $waitMs)) { $waitMs = [int]($deadline - $now) }',
  '}',
  'if (-not $pending.AsyncWaitHandle.WaitOne($waitMs)) { [Environment]::Exit(1) }',
  '$reader.EndInvoke($pending)',
  'if ($reader.HadErrors) { exit 1 }',
  '$reader.Dispose()',
].join('\n');

async function windowsRegistry(): Promise<Installations> {
  const executable = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const { stdout } = await promisify(execFile)(
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', registryScript],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    },
  );
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error('Invalid registry output');
  const installations: Installations = new Map();
  for (const row of rows) {
    if (record(row) && typeof row.id === 'string' && typeof row.root === 'string') {
      installations.set(key(row.id), row.root);
    }
  }
  return installations;
}

function readRegistrations() {
  const sources: Promise<Installations>[] = [];
  if (process.platform === 'win32') {
    // DesktopPlatformWindows inserts valid per-user keys into the launcher map last.
    sources.push(windowsRegistry(), launcher(join(process.env.ProgramData ?? 'C:\\ProgramData', 'Epic')));
  } else if (process.platform === 'darwin') {
    const settings = join(homedir(), 'Library', 'Application Support', 'Epic');
    sources.push(launcher(settings), installIni(settings));
  } else if (process.platform === 'linux') {
    sources.push(installIni(join(homedir(), '.config', 'Epic')));
  }
  return Promise.allSettled(sources);
}

let registrations: ReturnType<typeof readRegistrations> | undefined;

export async function registeredRoots(id: string): Promise<{ roots: string[]; readFailed: boolean }> {
  const sources = await (registrations ??= readRegistrations());
  const roots = new Set<string>();
  let readFailed = false;
  for (const source of sources) {
    if (source.status === 'rejected') {
      readFailed = true;
      continue;
    }
    const root = source.value.get(key(id));
    if (root) roots.add(root);
  }
  return { roots: [...roots], readFailed };
}
