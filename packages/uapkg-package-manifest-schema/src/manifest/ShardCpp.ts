import { posix } from 'node:path';
import type { ShardManifest } from '#package-manifest-schema/manifest/ShardManifestSchema.ts';

import { Experiments, manifestContext } from '@uapkg/common-schema';
import {
  parseRuntimeReflection,
  type ShardReflection,
} from '#package-manifest-schema/experimental/runtime-reflection/Parser.ts';
import { marker, candidates, roots, members } from '#package-manifest-schema/manifest/ShardMarkup.ts';
export interface ShardToken {
  text: string;
  offset: number;
}

// Treat comments as whitespace between directive tokens. Keep the source
// offsets intact for diagnostics and for rewriting literal UHT includes.
const gap = String.raw`(?:[ \t\v\f]|\\\r?\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*`;
const literalHeader = String.raw`(?:"[^"\r\n]+"|<[^>\r\n]+>)`;
const directiveKinds = [
  String.raw`(?<condition>if|ifdef|ifndef|elif|else|endif)\b`,
  String.raw`include\b${gap}(?<header>${literalHeader}|\w+)`,
  String.raw`(?<operation>define|undef)\b${gap}(?<name>\w+)(?:${gap}(?<value>${literalHeader}))?`,
];
const directive = new RegExp(`#${gap}(?:${directiveKinds.join('|')})`, 'y');

// Keep offsets in the original text. Treat literals and includes as indivisible tokens.
// UHT still parses the actual specifiers, members, inheritance and function signatures.
export function scanShardCpp(source: string) {
  const tokens: ShardToken[] = [];
  const includes: ShardToken[] = [];
  const guards: ShardToken[] = [];
  let depth = 0;
  let macroImport: { path: string; offset: number } | undefined;
  let lastInclude = -1;
  let lineStart = true;
  const definedHeaders = new Map<string, string>();
  const pattern =
    /\/\/(?:\\\r?\n|[^\n])*|\/\*[\s\S]*?\*\/|(?:u8?|U|L)?R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\])*"|(?<![0-9a-fA-F])'(?:\\[^\r\n]|[^'\\\r\n])*'|\\\r?\n|\n|\w+|[^\s]/g;
  for (let match; (match = pattern.exec(source));) {
    const text = match[0];
    if (text === '\n') {
      lineStart = true;
      continue;
    }
    if (text.startsWith('//') || text.startsWith('/*') || text.endsWith('\n')) continue;
    const offset = match.index;
    // A continued macro body can contain # operators that look like directives.
    if (lineStart && text === '#') {
      directive.lastIndex = offset;
      const parsed = directive.exec(source);
      const parts = parsed?.groups;
      if (parts?.condition) {
        // Preserve the original guards for the IDE's global include prelude.
        // Only depth matters for diagnosing simple include macros.
        const kind = parts.condition;
        if (kind === 'endif') depth = Math.max(0, depth - 1);
        else if (kind.startsWith('if')) depth++;
        let end = source.indexOf('\n', offset);
        while (end !== -1 && source[end - (source[end - 1] === '\r' ? 2 : 1)] === '\\')
          end = source.indexOf('\n', end + 1);
        guards.push({ offset, text: source.slice(offset, end === -1 ? source.length : end).trimEnd() });
      } else if (parts?.name) {
        // Diagnose a simple literal macro without trying to evaluate its guards.
        if (parts.operation === 'define' && parts.value && !depth) definedHeaders.set(parts.name, parts.value);
        else definedHeaders.delete(parts.name);
      } else if (parsed && parts?.header) {
        const literal = /^[<"]/.test(parts.header);
        const macro = !literal && definedHeaders.get(parts.header);
        if (macro && !macroImport) {
          const path = macro.slice(1, -1);
          if (posix.normalize(path.replaceAll('\\', '/')).toLowerCase().startsWith('uapkg/'))
            macroImport = { path, offset };
        }
        if (literal) {
          lineStart = false;
          pattern.lastIndex = directive.lastIndex;
          lastInclude = offset;
          includes.push({ text: parsed[0], offset });
          continue;
        }
      }
    }
    lineStart = false;
    tokens.push({ text, offset });
  }
  return {
    tokens,
    includes,
    guards,
    generated: includes.filter((t) => /\.generated\.h[">]$/.test(t.text)),
    lastInclude,
    macroImport,
  };
}

export function validateShardCpp(
  file: string,
  source: string,
  manifest: Pick<ShardManifest, 'shardType' | 'experimental'>,
): ShardReflection | undefined {
  if (!candidates.test(source) && !(source.includes('define') && /uapkg[\\/]/i.test(source))) return;
  const scan = scanShardCpp(source);
  const { tokens, includes, generated, macroImport } = scan;
  if (macroImport) {
    const line = source.slice(0, macroImport.offset).split('\n').length;
    throw new Error(
      file +
        ':' +
        line +
        ': Macro-generated uapkg include. Use #include "' +
        macroImport.path +
        '" directly, optionally inside #if.',
    );
  }
  const { shardType } = manifest;
  const feature = Experiments.RuntimeShardReflection;
  if (shardType === 'runtime' && manifestContext(manifest).experiments.has(feature))
    return parseRuntimeReflection(file, source, shardType, scan);
  const unsupported = tokens.find(
    ({ text }, i) =>
      tokens[i + 1]?.text === '(' &&
      (roots.has(text) ||
        members.has(text) ||
        text === marker ||
        text.startsWith('DECLARE_DYNAMIC_') ||
        /^IMPLEMENT_(?:PRIMARY_GAME_MODULE|GAME_MODULE|MODULE)$/.test(text)),
  );
  const first = unsupported ?? generated[0] ?? includes.find((h) => h.text.includes('uapkg/reflection/'));
  if (!first) return;
  const where = file + ':' + source.slice(0, first.offset).split('\n').length + ': ' + first.text;
  if (unsupported?.text.startsWith('IMPLEMENT_'))
    throw new Error(where + ' Unreal module registration is not supported in shard sources.');
  const reason =
    shardType === 'embedded'
      ? 'Embedded shards cannot declare reflection. Reflection includes are private to the runtime shard. Use a plugin or an opted-in runtime shard.'
      : 'Runtime shard reflection is disabled. Use ordinary C++, move declarations to a plugin, or enable experimental.' +
        feature.id +
        ' in this runtime shard and every consumer. This unstable experiment may be removed.';
  throw new Error(where + ' — ' + reason);
}
