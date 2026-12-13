import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export async function gameProjectRoot(start: string): Promise<string> {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const path = join(dir, 'uapkg.json');
    try {
      const manifest = JSON.parse(await readFile(path, 'utf8'));
      if (manifest.kind === 'project') return dir;
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`Fix the JSON in "${path}" and retry.\n${error.message}`);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dirname(dir) === dir)
      throw new Error(
        `No project manifest found in "${start}" or its parent folders.\nRun this command from a project whose uapkg.json contains "kind": "project".`,
      );
  }
}
