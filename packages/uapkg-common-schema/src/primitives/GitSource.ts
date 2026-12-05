import { z } from 'zod';

function hasControlOrSpace(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) return true;
  }
  return false;
}

/** Safe remote Git URL; credentials are supplied by Git/SSH configuration. */
export const GitUrlSchema = z
  .string()
  .min(1)
  .refine((value) => {
    if (value.startsWith('-') || hasControlOrSpace(value)) return false;
    if (/^[A-Za-z0-9._-]+@(?!-)[A-Za-z0-9.-]+:[^:]+$/.test(value)) return true;
    try {
      const url = new URL(value);
      return (
        ['https:', 'ssh:', 'git:'].includes(url.protocol) &&
        !!url.hostname &&
        !url.hostname.startsWith('-') &&
        !url.password &&
        !(url.protocol !== 'ssh:' && url.username) &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, 'Expected an HTTPS, SSH, or Git repository URL without embedded credentials.')
  .brand('RegistryURL');

/** Full SHA-1 or SHA-256 commit object ID. */
export const GitCommitSchema = z
  .string()
  .regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/, 'Expected a full Git commit ID.');
export const GitBranchSchema = z
  .string()
  .min(1)
  .refine(
    (branch) =>
      !branch.startsWith('-') &&
      !branch.startsWith('/') &&
      !branch.endsWith('/') &&
      !branch.endsWith('.') &&
      !branch.includes('..') &&
      !branch.includes('@{') &&
      !branch.includes('//') &&
      !hasControlOrSpace(branch) &&
      !['~', '^', ':', '?', '*', '[', '\\'].some((char) => branch.includes(char)) &&
      branch.split('/').every((part) => !!part && !part.startsWith('.') && !part.endsWith('.lock')),
    'Expected a valid Git branch name.',
  );
export const GitSubdirectorySchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.includes('\\') &&
      !path.includes(':') &&
      !path.startsWith('/') &&
      path.split('/').every((part) => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
    'Expected a safe repository-relative folder.',
  )
  .brand('InstallPath');
