export const marker = 'UAPKG_REFLECTED';

// UE 5.7.3, relative to Engine/Source. Keep this in sync with the discovery regex in
// Programs/UnrealBuildTool/System/SourceFileMetadataCache.cs (ReflectionMarkupRegex).
export const declarations = new Map([
  ['UCLASS', { keyword: 'class', prefix: /^[UA]/ }],
  ['USTRUCT', { keyword: 'struct', prefix: /^F/ }],
  ['UENUM', { keyword: 'enum', prefix: /^E/ }],
  ['UINTERFACE', { keyword: 'class', prefix: /^U/ }],
  ['VMODULE', { keyword: 'namespace', prefix: /^[A-Za-z]/ }],
]);
export const roots = new Set([...declarations.keys(), 'UDELEGATE']);
// Runtime/CoreUObject/Public/UObject/ObjectMacros.h and Programs/Shared/EpicGames.UHT/Parsers/
// (especially UhtFunctionParser.IsValidateDelegateDeclaration and UhtScriptStructParser).
export const members = new Set([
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
export const candidates = new RegExp(
  '\\.generated\\.h|uapkg/reflection/|\\b(?:IMPLEMENT_|DECLARE_DYNAMIC_|UAPKG_REFLECTED|' +
    [...roots, ...members].join('|') +
    ')',
);
