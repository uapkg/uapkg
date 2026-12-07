import { Minimatch } from 'minimatch';
import { validatePatchPath } from '@uapkg/package-manifest';

type FilterOption = 'include' | 'exclude';

/** A literal filename wins over a glob with the same spelling, including names such as Mesh[1].cpp. */
export function resolvePatchFilters(
  option: FilterOption,
  inputs: readonly string[] | undefined,
  files: ReadonlySet<string>,
  directories: ReadonlySet<string> | undefined,
  name: string,
  source: 'working' | 'saved' = 'working',
) {
  const filters = [];
  const seen = new Set<string>();
  for (const input of inputs ?? []) {
    const portable = input.replaceAll('\\', '/');
    const path = portable === './' ? '.' : portable.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    if (seen.has(path)) continue;
    seen.add(path);
    const literal = path === '.' || files.has(path) || directories?.has(path);
    let matcher: Minimatch | undefined;
    if (!literal) {
      try {
        matcher = new Minimatch(path, { platform: 'linux', magicalBraces: true, nonegate: true, nocomment: true });
        // Keep directory boundaries visible while validating each expansion, including any parent traversal.
        for (const pattern of [path, ...matcher.globSet])
          validatePatchPath(pattern.replace(/\[:[a-z]+:\]/gi, '_').replace(/[*?|]/g, '_'));
      } catch (cause) {
        throw new Error(
          `Invalid --${option} path ${JSON.stringify(input)}. Use a file, folder or pattern relative to the plugin, such as "Source/**/*.cpp".`,
          { cause },
        );
      }
    }
    const matches = new Set<string>();
    for (const file of files) {
      if (!matcher) {
        if (path === '.' || file === path || file.startsWith(path + '/')) matches.add(file);
        continue;
      }
      // A glob may match the file itself or a directory containing it.
      let candidate = file;
      while (candidate) {
        if (matcher.match(candidate)) {
          matches.add(file);
          break;
        }
        const split = candidate.lastIndexOf('/');
        if (split < 0) break;
        candidate = candidate.slice(0, split);
      }
    }
    // Minimatch can optimize singleton character classes into plain strings.
    if (matcher && option === 'include' && !matches.size && !matcher.hasMagic() && !/\[[^/\]]+\]/.test(path))
      throw new Error(
        source === 'saved'
          ? `No saved patch file or folder matches --include "${path}".\nRun "uapkg patch show ${name}" to see the saved paths.`
          : `No plugin file or folder matches --include "${path}".\nRun "uapkg patch status ${name}" to see changed files. Use a path relative to the plugin folder.`,
      );
    filters.push({ option, path, matches });
  }
  return filters;
}
