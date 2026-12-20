import { posix } from 'node:path';
import type { ShardManifest } from '#package-manifest-schema/manifest/ShardManifestSchema.ts';

import type { ShardToken, scanShardCpp } from '#package-manifest-schema/manifest/ShardCpp.ts';
import { marker, roots, members, declarations } from '#package-manifest-schema/manifest/ShardMarkup.ts';
export function isReflectionHeader(file: string) {
  return file === 'src/reflection.h' || (/^(?:src|include)\/reflection\//.test(file) && file.endsWith('.h'));
}

/** The implementation's stable include spelling, independent of the resolved runtime module. */
export function reflectionPath(file: string) {
  const path = file === 'src/reflection.h' ? 'reflection.h' : file.replace(/^(?:src|include)\/reflection\//, '');
  if (!isReflectionHeader(file) || path.split('/').some((part) => !part || /[. ]$|[\\:<>"|?*\p{Cc}]/u.test(part)))
    throw new Error(file + ': Expected a portable header path under include/reflection/ or src/reflection/.');
  return 'uapkg/reflection/' + path;
}

export interface ShardReflection {
  file: string;
  source: string;
  includes: ShardToken[];
  guards: ShardToken[];
  tokens: ShardToken[];
  names: Map<string, 'type' | 'namespace'>;
  declarations: ShardToken[];
  references: (ShardToken & { name: string })[];
  verseNames: ShardToken[];
  generatedInclude: ShardToken;
}

function afterArguments(file: string, tokens: ShardToken[], open: number) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i]!.text === '(') depth++;
    if (tokens[i]!.text === ')' && --depth === 0) return i + 1;
  }
  throw new Error('Unclosed declaration in ' + file);
}

// UhtFieldSpecifiers.VerseCommonSpecifier uses the explicit Verse name as the
// engine identity, independently of the C++ identifier. Only this literal may change.
function verseName(file: string, tokens: ShardToken[], start: number, end: number) {
  for (let i = start; i < end; i++) {
    if (tokens[i]!.text.toLowerCase() !== 'verse' || tokens[i + 1]?.text !== '=' || tokens[i + 2]?.text !== '(')
      continue;
    const stop = afterArguments(file, tokens, i + 2);
    for (let j = i + 3; j < stop; j++) {
      if (tokens[j]!.text.toLowerCase() === 'name' && tokens[j + 1]?.text === '=') {
        const value = tokens[j + 2];
        if (!value || !/^"[A-Za-z_]\w*"$/.test(value.text))
          throw new Error(file + ': Use a quoted identifier for Verse Name.');
        return value;
      }
    }
  }
}

export function parseRuntimeReflection(
  file: string,
  source: string,
  shardType: ShardManifest['shardType'],
  scan: ReturnType<typeof scanShardCpp>,
): ShardReflection | undefined {
  const { tokens, includes, guards, generated, lastInclude } = scan;
  const names = new Map<string, 'type' | 'namespace'>();
  const verseNames: ShardToken[] = [];
  const exposed = file.startsWith('include/');
  const reflectionHeader = shardType === 'runtime' && isReflectionHeader(file);
  const declared: ShardToken[] = [];
  const references: ShardReflection['references'] = [];
  const at = (index: number) => tokens[index]?.text ?? '';
  const fail = (message: string): never => {
    throw new Error(file + ': ' + message);
  };
  const requireReflection = () => {
    if (!reflectionHeader)
      fail(
        'Unreal reflection declarations belong in src/reflection/*.h, src/reflection.h or include/reflection/*.h of a runtime shard.',
      );
  };
  if (includes.some(({ text }) => /["<]uapkg\/reflection\//.test(text))) {
    if (reflectionHeader) fail('Use a relative include between reflection headers, e.g. #include "Data/Value.h".');
    if (shardType !== 'runtime')
      fail('uapkg/reflection/ includes are private to the runtime shard that declares them.');
  }
  if (generated.length) requireReflection();
  let depth = 0;
  let marked = generated.length !== 0;
  let discovered = false;
  for (let i = 0; i < tokens.length; i++) {
    const macro = at(i);
    if (macro === '{') depth++;
    if (macro === '}') depth--;
    if (at(i + 1) !== '(') continue;
    if (/^IMPLEMENT_(?:PRIMARY_GAME_MODULE|GAME_MODULE|MODULE)$/.test(macro))
      fail('Unreal module registration is not supported in shard sources.');
    if (macro === marker) {
      if (!/^[A-Za-z]\w*$/.test(at(i + 2)) || at(i + 3) !== ')') fail('Use UAPKG_REFLECTED(TypeName).');
      if (shardType === 'runtime' && file.startsWith('src/') && file.endsWith('.cpp')) {
        i += 3;
        continue;
      }
      requireReflection();
      marked = true;
      const offset = tokens[i]!.offset;
      references.push({ offset, text: source.slice(offset, tokens[i + 3]!.offset + 1), name: at(i + 2) });
      i += 3;
      continue;
    }
    const delegate = macro.startsWith('DECLARE_DYNAMIC_');
    if (!roots.has(macro) && !members.has(macro) && !delegate) continue;
    requireReflection();
    marked = true;
    // UBT checks the beginning of each line, before UHT has parsed any tokens.
    if (roots.has(macro)) {
      const offset = tokens[i]!.offset;
      if (!source.slice(source.lastIndexOf('\n', offset - 1) + 1, offset).trim()) discovered = true;
    }
    if (members.has(macro) || macro === 'UDELEGATE') continue;
    if (depth !== 0) fail(macro + ' must be at file scope. uapkg supplies aliases in UAPKG_RUNTIME.');
    let j = i + 2;
    let prefix = /^F/;
    if (delegate) {
      if (macro.includes('_RetVal')) {
        while (j < tokens.length && at(j) !== ',' && at(j) !== ')') j++;
        j++;
      }
    } else {
      j = afterArguments(file, tokens, i + 1);
      const verse = verseName(file, tokens, i + 2, j - 1);
      if (verse) verseNames.push(verse);
      else if (macro === 'VMODULE') fail('Use VMODULE(Verse=(Name="Example")) with a Verse-enabled engine.');
      const declaration = declarations.get(macro)!;
      prefix = declaration.prefix;
      if (at(j++) !== declaration.keyword) fail('Expected ' + declaration.keyword + ' after ' + macro + '.');
      if (macro === 'UENUM' && at(j++) !== 'class') fail('Use enum class for a reflected enum.');
    }
    if (exposed && ['UCLASS', 'USTRUCT', 'UINTERFACE'].includes(macro)) {
      if (at(j) !== 'UAPKG_EXPORT')
        fail('Public ' + macro + ' requires UAPKG_EXPORT after the class or struct keyword.');
      j++;
    }
    const name = at(j);
    if (!/^[A-Za-z]\w+$/.test(name) || !prefix.test(name) || name.endsWith('_API') || name === 'UAPKG_EXPORT')
      fail(
        exposed
          ? 'Expected a named public declaration after ' + macro + '.'
          : 'Expected a named private declaration after ' + macro + ' without an export macro.',
      );
    if (names.has(name)) fail('Duplicate reflected name ' + name + '.');
    names.set(name, macro === 'VMODULE' ? 'namespace' : 'type');
    declared.push(tokens[j]!);
    if (macro === 'UINTERFACE') {
      const counterpart = 'I' + name.slice(1);
      // Match only the file-scope interface class, never another namespace's class.
      let scope = 0;
      let partner: ShardToken | undefined;
      for (let k = j + 1; k < tokens.length; k++) {
        if (at(k) === '{') scope++;
        if (at(k) === '}') scope--;
        const next = k + (exposed && at(k + 1) === 'UAPKG_EXPORT' ? 2 : 1);
        if (scope === 0 && at(k) === 'class' && at(next) === counterpart && ['{', ':'].includes(at(next + 1))) {
          if (exposed && at(k + 1) !== 'UAPKG_EXPORT') fail('Export both interface classes with UAPKG_EXPORT.');
          partner = tokens[next];
          break;
        }
      }
      if (!partner) return fail('Declare class ' + counterpart + ' at file scope after ' + name + '.');
      declared.push(partner);
      names.set(counterpart, 'type');
    }
  }
  if (!marked) return;
  if (!names.size) fail('Expected a reflected type, dynamic delegate or VMODULE declaration.');
  if (!discovered) fail('Start a line with a UHT declaration. Add UDELEGATE() before a standalone dynamic delegate.');
  const expected = posix.basename(file, '.h') + '.generated.h';
  const generatedInclude = generated[0];
  if (
    !generatedInclude ||
    generated.length !== 1 ||
    !generatedInclude.text.endsWith('"' + expected + '"') ||
    generatedInclude.offset !== lastInclude
  )
    throw new Error(file + ': Add #include "' + expected + '" once as the last include.');
  return {
    file,
    source,
    names,
    generatedInclude,
    verseNames,
    includes,
    guards,
    tokens,
    declarations: declared,
    references,
  };
}

/** Resolve only quoted, file-relative includes. Engine includes are left intact. */
export function reflectionInclude(header: ShardReflection, directive: ShardToken) {
  const path = /"([^"]+)"$/.exec(directive.text)?.[1];
  return path && posix.join(posix.dirname(header.file), path);
}

/** Cross-header checks run after discovery, so packaging, Git and installation use the same contract. */
export function validateReflectionHeaders(headers: readonly ShardReflection[], build?: ShardManifest['build']) {
  const declared = new Set(headers.map((h) => reflectionPath(h.file).slice('uapkg/reflection/'.length)));
  for (const condition of build?.conditions ?? []) {
    if (!('reflectionHeaders' in condition) || !Array.isArray(condition.reflectionHeaders)) continue;
    for (const file of condition.reflectionHeaders) {
      if (!declared.has(file))
        throw new Error(
          'Unknown build.conditions reflection header "' +
            file +
            '". Use the exact path of a reflected .h file relative to include/reflection/ or src/reflection/.',
        );
    }
  }
  const byPath = new Map(headers.map((h) => [h.file, h]));
  const owners = new Map<string, string>();
  const paths = new Map<string, string>();
  for (const { file, names } of headers) {
    const path = reflectionPath(file).toLowerCase();
    const previous = paths.get(path);
    if (previous)
      throw new Error(file + ': Reflection include path conflicts with ' + previous + '. Rename one header.');
    paths.set(path, file);
    for (const name of names.keys()) {
      const other = owners.get(name);
      if (other) throw new Error(file + ': Duplicate reflected name ' + name + ' also declared in ' + other + '.');
      owners.set(name, file);
    }
  }
  const pending = new Set<string>();
  const resolved = new Map<string, Set<string>>();
  function visit(header: ShardReflection) {
    const { file, includes, declarations, references, tokens } = header;
    const known = resolved.get(file);
    if (known) return known;
    if (pending.has(file)) throw new Error('Circular reflection include: ' + [...pending, file].join(' -> '));
    pending.add(file);
    const visible = new Set([file]);
    for (const directive of includes) {
      const path = reflectionInclude(header, directive);
      if (path && file.startsWith('include/') && path.startsWith('src/'))
        throw new Error(
          file +
            ': Public reflection cannot include private header ' +
            path +
            '. Move the required type to include/reflection/.',
        );
      const target = path && byPath.get(path);
      if (target) for (const imported of visit(target)) visible.add(imported);
    }
    pending.delete(file);
    for (const { name } of references) {
      const owner = owners.get(name);
      if (!owner) throw new Error(file + ': Unknown reflected type ' + name + ' in UAPKG_REFLECTED.');
      if (file.startsWith('include/') && owner.startsWith('src/'))
        throw new Error(
          file + ': ' + name + ' is private to ' + owner + '. Move its declaration to include/reflection/.',
        );
      if (!visible.has(owner))
        throw new Error(
          file + ': Include "' + posix.relative(posix.dirname(file), owner) + '" before using ' + name + '.',
        );
    }
    // A matching spelling is never permission to rewrite. Qualified foreign names
    // and member access stay literal. Flag ambiguous unmarked references early.
    const declarationOffsets = new Set(declarations.map((t) => t.offset));
    for (const [i, t] of tokens.entries()) {
      if (!owners.has(t.text) || declarationOffsets.has(t.offset)) continue;
      const before = tokens[i - 1]?.text;
      const prior = tokens[i - 2]?.text;
      if (
        (prior === marker && before === '(') ||
        (prior === ':' && before === ':') ||
        before === '.' ||
        (prior === '-' && before === '>')
      )
        continue;
      const line = header.source.slice(0, t.offset).split('\n').length;
      throw new Error(
        file +
          ':' +
          line +
          ': Ambiguous ' +
          t.text +
          '. Use UAPKG_REFLECTED(' +
          t.text +
          ') for a reflected reference or qualify the unrelated name.',
      );
    }
    resolved.set(file, visible);
    return visible;
  }
  for (const header of headers) visit(header);
  return resolved;
}
