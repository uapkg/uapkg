import type { ShardManifest } from '#package-manifest-schema/manifest/ShardManifestSchema.ts';

export const reflectionHeader = 'src/reflection.h';

// UE 5.7.3, relative to Engine/Source. Keep this in sync with the discovery regex in
// Programs/UnrealBuildTool/System/SourceFileMetadataCache.cs (ReflectionMarkupRegex).
const declarations = new Map([
  ['UCLASS', { keyword: 'class', prefix: /^[UA]/ }],
  ['USTRUCT', { keyword: 'struct', prefix: /^F/ }],
  ['UENUM', { keyword: 'enum', prefix: /^E/ }],
  ['UINTERFACE', { keyword: 'class', prefix: /^U/ }],
  ['VMODULE', { keyword: 'namespace', prefix: /^[A-Za-z]/ }],
]);
const roots = new Set([...declarations.keys(), 'UDELEGATE']);
// Runtime/CoreUObject/Public/UObject/ObjectMacros.h and Programs/Shared/EpicGames.UHT/Parsers/
// (especially UhtFunctionParser.IsValidateDelegateDeclaration and UhtScriptStructParser).
const members = new Set([
  'UPROPERTY',
  'UFUNCTION',
  'UMETA',
  'UPARAM',
  'RIGVM_METHOD',
  'GENERATED_BODY',
  'GENERATED_BODY_LEGACY',
  'GENERATED_UCLASS_BODY',
  'GENERATED_USTRUCT_BODY',
  'GENERATED_UINTERFACE_BODY',
  'GENERATED_IINTERFACE_BODY',
]);

// Most shards have no UHT markup. Avoid allocating a token per C++ word for those files.
const candidates = new RegExp(
  '\\.generated\\.h|\\b(?:IMPLEMENT_|DECLARE_DYNAMIC_|' + [...roots, ...members].join('|') + ')',
);

interface Token {
  text: string;
  offset: number;
}

export interface ShardReflection {
  source: string;
  names: Map<string, 'type' | 'namespace'>;
  references: Token[];
  verseNames: Token[];
  generatedInclude: Token;
}

// Keep offsets in the original text. Treat literals and includes as indivisible tokens.
// UHT still parses the actual specifiers, members, inheritance and function signatures.
function scan(source: string) {
  const tokens: Token[] = [];
  const generated: Token[] = [];
  let lastInclude = -1;
  const pattern =
    /\/\/(?:\\\r?\n|[^\n])*|\/\*[\s\S]*?\*\/|(?:u8?|U|L)?R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|#\s*include\s*["<][^">\r\n]*[">]|\w+|[^\s]/g;
  for (const match of source.matchAll(pattern)) {
    const text = match[0];
    if (text.startsWith('//') || text.startsWith('/*')) continue;
    if (text.startsWith('#') && text.length > 1) {
      lastInclude = match.index;
      if (/\.generated\.h[">]$/.test(text)) generated.push({ text, offset: match.index });
      continue;
    }
    tokens.push({ text, offset: match.index });
  }
  return { tokens, generated, lastInclude };
}

function afterArguments(tokens: Token[], open: number) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i]!.text === '(') depth++;
    if (tokens[i]!.text === ')' && --depth === 0) return i + 1;
  }
  throw new Error('Unclosed declaration in ' + reflectionHeader);
}

// UhtFieldSpecifiers.VerseCommonSpecifier uses the explicit Verse name as the
// engine identity, independently of the C++ identifier. Only this literal may change.
function verseName(tokens: Token[], start: number, end: number) {
  for (let i = start; i < end; i++) {
    if (tokens[i]!.text.toLowerCase() !== 'verse' || tokens[i + 1]?.text !== '=' || tokens[i + 2]?.text !== '(')
      continue;
    const stop = afterArguments(tokens, i + 2);
    for (let j = i + 3; j < stop; j++) {
      if (tokens[j]!.text.toLowerCase() === 'name' && tokens[j + 1]?.text === '=') {
        const value = tokens[j + 2];
        if (!value || !/^"[A-Za-z_]\w*"$/.test(value.text))
          throw new Error(reflectionHeader + ': Use a quoted identifier for Verse Name.');
        return value;
      }
    }
  }
}

export function validateShardCpp(
  file: string,
  source: string,
  { shardType }: Pick<ShardManifest, 'shardType'>,
): ShardReflection | undefined {
  if (!candidates.test(source)) return;
  const { tokens, generated, lastInclude } = scan(source);
  const names = new Map<string, 'type' | 'namespace'>();
  const verseNames: Token[] = [];
  const privateHeader = shardType === 'runtime' && file === reflectionHeader;
  const at = (index: number) => tokens[index]?.text ?? '';
  const fail = (message: string): never => {
    throw new Error(file + ': ' + message);
  };
  const requirePrivate = () => {
    if (!privateHeader) fail('Unreal reflection declarations belong in src/reflection.h of a runtime shard.');
  };
  if (generated.length) requirePrivate();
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
    const delegate = macro.startsWith('DECLARE_DYNAMIC_');
    if (!roots.has(macro) && !members.has(macro) && !delegate) continue;
    requirePrivate();
    marked = true;
    // UBT checks the beginning of each line, before UHT has parsed any tokens.
    if (roots.has(macro)) {
      const offset = tokens[i]!.offset;
      if (!source.slice(source.lastIndexOf('\n', offset - 1) + 1, offset).trim()) discovered = true;
    }
    if (members.has(macro) || macro === 'UDELEGATE') continue;
    if (depth !== 0) fail(macro + ' must be at file scope. uapkg supplies private aliases in UAPKG_RUNTIME.');
    let j = i + 2;
    let prefix = /^F/;
    if (delegate) {
      if (macro.includes('_RetVal')) {
        while (j < tokens.length && at(j) !== ',' && at(j) !== ')') j++;
        j++;
      }
    } else {
      j = afterArguments(tokens, i + 1);
      const verse = verseName(tokens, i + 2, j - 1);
      if (verse) verseNames.push(verse);
      else if (macro === 'VMODULE') fail('Use VMODULE(Verse=(Name="Example")) with a Verse-enabled engine.');
      const declaration = declarations.get(macro)!;
      prefix = declaration.prefix;
      if (at(j++) !== declaration.keyword) fail('Expected ' + declaration.keyword + ' after ' + macro + '.');
      if (macro === 'UENUM' && at(j++) !== 'class') fail('Use enum class for a private reflected enum.');
    }
    const name = at(j);
    if (!/^[A-Za-z]\w+$/.test(name) || !prefix.test(name) || name.endsWith('_API') || name === 'UAPKG_EXPORT')
      fail('Expected a named private declaration after ' + macro + ' without an export macro.');
    if (names.has(name)) fail('Duplicate reflected name ' + name + '.');
    names.set(name, macro === 'VMODULE' ? 'namespace' : 'type');
    if (macro === 'UINTERFACE') names.set('I' + name.slice(1), 'type');
  }
  if (!marked) return;
  if (!names.size) fail('Expected a reflected type, dynamic delegate or VMODULE declaration.');
  if (!discovered) fail('Start a line with a UHT declaration. Add UDELEGATE() before a standalone dynamic delegate.');
  const generatedInclude = generated[0];
  if (
    !generatedInclude ||
    generated.length !== 1 ||
    !generatedInclude.text.endsWith('"reflection.generated.h"') ||
    generatedInclude.offset !== lastInclude
  )
    throw new Error(file + ': Add #include "reflection.generated.h" once as the last include.');
  return { source, names, generatedInclude, verseNames, references: tokens.filter((token) => names.has(token.text)) };
}
