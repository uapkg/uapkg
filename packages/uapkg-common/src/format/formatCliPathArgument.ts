/** A path that is safe to paste as one argument in a command suggestion. */
export function formatCliPathArgument(path: string): string | undefined {
  if (!/^[\w ./-]+$/.test(path) || path.startsWith('-')) return undefined;
  return path.includes(' ') ? '"' + path + '"' : path;
}
