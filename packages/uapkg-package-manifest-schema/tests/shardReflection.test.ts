import { expect, it } from 'vite-plus/test';
import { validateReflectionHeaders, validateShardCpp, validateShardFiles } from '../src/index.ts';

const reflectionHeader = 'src/reflection.h';
const runtime = { experimental: { runtimeShardReflection: true }, shardType: 'runtime' } as const;
const embedded = { shardType: 'embedded' } as const;
const header = '#pragma once\n#include "reflection.generated.h"\n';
const parse = (code: string) => validateShardCpp(reflectionHeader, header + code, runtime);

it('matches the UE 5.7.3 header discovery list and private reflected identifiers', () => {
  const result = parse(
    [
      'UCLASS(Transient, meta=(DisplayName="a (test)")) class UState : public UObject { GENERATED_BODY() };',
      'USTRUCT() struct FValue { GENERATED_BODY() UPROPERTY() int32 Value; };',
      'UENUM() enum class EMode : uint8 { Yes UMETA(DisplayName="Yes") };',
      'UINTERFACE() class UProbe : public UInterface {}; class IProbe {};',
      'UDELEGATE() DECLARE_DYNAMIC_DELEGATE_OneParam(FChanged, int32, NewValue);',
      'DECLARE_DYNAMIC_DELEGATE_RetVal(bool, FCheck);',
      'VMODULE(Verse=(Name="Example")) namespace Example {}',
    ].join('\n'),
  );
  expect([...result!.names.keys()]).toEqual([
    'UState',
    'FValue',
    'EMode',
    'UProbe',
    'IProbe',
    'FChanged',
    'FCheck',
    'Example',
  ]);
  expect(result!.names.get('Example')).toBe('namespace');
});

it.each([
  'UCLASS',
  'USTRUCT',
  'UENUM',
  'UINTERFACE',
  'UDELEGATE',
  'VMODULE',
  'UFUNCTION',
  'UPROPERTY',
  'UMETA',
  'UPARAM',
  'RIGVM_METHOD',
  'GENERATED_BODY',
  'GENERATED_BODY_LEGACY',
  'GENERATED_UCLASS_BODY',
  'GENERATED_IINTERFACE_BODY',
  'GENERATED_UINTERFACE_BODY',
  'GENERATED_USTRUCT_BODY',
  'DECLARE_DYNAMIC_MULTICAST_DELEGATE',
])('limits %s to runtime reflection headers', (macro) => {
  for (const [file, settings] of [
    ['src/Probe.cpp', runtime],
    ['include/shard.h', runtime],
    [reflectionHeader, embedded],
  ] as const)
    expect(() => validateShardCpp(file, macro + '()', settings)).toThrow('reflection');
});

it('skips comments and literal contents, including raw C++ strings', () => {
  expect(
    validateShardCpp(
      'include/shard.h',
      [
        '// USTRUCT()',
        '/* UFUNCTION() */',
        'constexpr auto S = "UPROPERTY()";',
        'auto Text = R"abc(" UCLASS() IMPLEMENT_MODULE() ")abc";',
      ].join('\n'),
      embedded,
    ),
  ).toBeUndefined();
});

it('rejects ambiguous or unsupported declarations before invoking UHT', () => {
  expect(() => parse('namespace UAPKG_RUNTIME { USTRUCT() struct FName {}; }')).toThrow('file scope');
  expect(() => parse('UCLASS() class UAPKG_EXPORT UThing {};')).toThrow('private');
  expect(() => parse('UENUM() enum EMode {};')).toThrow('enum class');
  expect(() => parse('USTRUCT() struct FData {}; USTRUCT() struct FData {};')).toThrow('Duplicate');
  expect(() => parse('IMPLEMENT_MODULE(FMyModule, Foo)')).toThrow('module registration');
  expect(() => parse('DECLARE_DYNAMIC_DELEGATE(FCallback);')).toThrow('UDELEGATE');
  expect(() => parse('UINTERFACE() class UFoo {}; namespace Other { class IFoo {}; }')).toThrow('file scope');
  expect(() => parse('VMODULE() namespace Example {}')).toThrow('Verse');
  expect(() => parse('#include "Other.h"\nUSTRUCT() struct FData {};')).toThrow('last include');
  expect(() => validateShardCpp(reflectionHeader, 'USTRUCT() struct FValue {};', runtime)).toThrow(
    'reflection.generated.h',
  );
});

it('supports out-of-line members including explicit constructor names only in runtime implementations', () => {
  const cpp = [
    '#include "uapkg/reflection/Store.h"',
    'using UAPKG_RUNTIME::UStore;',
    'UStore::UAPKG_REFLECTED(UStore)() = default;',
    'UStore::~UAPKG_REFLECTED(UStore)() = default;',
    'void UStore::Set(int32 Value) { Counter.Value = Value; }',
  ].join('\n');
  expect(validateShardCpp('src/Store.cpp', cpp, runtime)).toBeUndefined();
  expect(() => validateShardCpp('src/Store.cpp', cpp, embedded)).toThrow('runtime shard');
  expect(() => validateShardCpp('include/shard.h', cpp, runtime)).toThrow('runtime shard');
  expect(() => validateShardCpp('src/Store.cpp', cpp + '\nUCLASS() class UOther {};', runtime)).toThrow(
    'runtime shard',
  );
});

it('rejects ambiguous or unsafe private forwarding paths', () => {
  const include = '#include "uapkg/reflection/Item.h"';
  expect(() => validateShardCpp('src/reflection/Store.h', include, runtime)).toThrow('relative include');
  expect(validateShardCpp('include/shard.h', include, runtime)).toBeUndefined();
  expect(() => validateShardCpp('src/Item.cpp', include, embedded)).toThrow('private to the runtime');
  expect(() =>
    validateShardFiles(['include/shard.h', 'src/impl/uapkg/reflection/Item.h', 'src/Impl.cpp'], runtime),
  ).toThrow('reserved');
  expect(validateShardCpp('src/Item.cpp', include, runtime)).toBeUndefined();
  const header = parse('USTRUCT() struct FData {};')!;
  for (const path of ['reflection.h', 'Reflection.h']) {
    expect(() => validateReflectionHeaders([header, { ...header, file: 'src/reflection/' + path }])).toThrow(
      'Reflection include path conflicts',
    );
  }
  for (const path of ['../File.h', '/Bad.h', 'a\\file.h', 'C:/Bad.h']) {
    expect(() => validateReflectionHeaders([{ ...header, file: 'src/reflection/' + path }])).toThrow('portable');
  }
});

it('checks explicit cross-header references without interpreting other C++ identifiers', () => {
  const item = validateShardCpp(
    'src/reflection/Data/Item.h',
    '#include "Item.generated.h"\nUSTRUCT() struct FItem {};',
    runtime,
  )!;
  const holder = (code: string, prefix = '#include "Data/Item.h"\n') =>
    validateShardCpp(
      'src/reflection/Store.h',
      prefix + '#include "Store.generated.h"\nUCLASS() class UStore { ' + code + ' };',
      runtime,
    )!;
  const reference = 'UPROPERTY() UAPKG_REFLECTED(FItem) Value;';
  expect(() => validateReflectionHeaders([holder(reference + ' OtherLibrary::FItem Other;'), item])).not.toThrow();
  expect(() => validateReflectionHeaders([holder(reference, ''), item])).toThrow('Include "Data/Item.h"');
  expect(() => validateReflectionHeaders([holder(reference)])).toThrow('Unknown reflected type FItem');
  expect(() => validateReflectionHeaders([holder('FItem Value;'), item])).toThrow('UAPKG_REFLECTED(FItem)');
  expect(() => validateReflectionHeaders([holder('UAPKG_REFLECTED(a::FItem) X;'), item])).toThrow(
    'UAPKG_REFLECTED(TypeName)',
  );
  expect(() => validateReflectionHeaders([item, { ...item, file: 'src/reflection/Other.h' }])).toThrow(
    'Duplicate reflected name FItem',
  );
  expect(() =>
    validateReflectionHeaders([
      holder(reference),
      { ...item, includes: [{ offset: 0, text: '#include "../Store.h"' }] },
    ]),
  ).toThrow('Circular reflection');
  expect(() => validateShardCpp('src/reflection/Other.h', item.source, runtime)).toThrow('Other.generated.h');
  expect(() => validateShardCpp('src/reflection/Item.h', item.source, embedded)).toThrow('runtime shard');
  expect(() => validateShardCpp('src/Item.h', item.source, runtime)).toThrow('runtime shard');
});

it('requires module exports on public runtime classes, structs and both halves of an interface', () => {
  const inspect = (source: string) =>
    validateShardCpp('include/reflection/Types.h', '#pragma once\n#include "Types.generated.h"\n' + source, runtime)!;
  const declarations = [
    'UCLASS() class UAPKG_EXPORT UInventory : public UObject {};',
    'USTRUCT() struct UAPKG_EXPORT FItem {};',
    'UENUM() enum class EKind : uint8 { Item };',
    'UINTERFACE() class UAPKG_EXPORT UShop : public UInterface {}; class UAPKG_EXPORT IShop {};',
  ];
  expect([...inspect(declarations.join('\n')).names.keys()]).toEqual([
    'UInventory',
    'FItem',
    'EKind',
    'UShop',
    'IShop',
  ]);
  for (const index of [0, 1, 3])
    expect(() => inspect(declarations[index]!.replace('UAPKG_EXPORT ', ''))).toThrow('UAPKG_EXPORT');
  expect(() => inspect(declarations[3]!.replace('UAPKG_EXPORT IShop', 'IShop'))).toThrow('Export both');
  expect(() => validateShardFiles(['include/shard.h', 'include/reflection/Shard.h', 'src/Value.cpp'], runtime)).toThrow(
    'reserved',
  );
});

it('keeps public reflection independent of private declarations and checks forwarding path collisions', () => {
  const secret = parse('UCLASS() class USecret {};')!;
  const check = (include: string, body: string) =>
    validateReflectionHeaders([
      secret,
      validateShardCpp(
        'include/reflection/Store.h',
        include + '\n#include "Store.generated.h"\nUCLASS() class UAPKG_EXPORT UStore { ' + body + ' };',
        runtime,
      )!,
    ]);
  expect(() => check('#include "../../src/reflection.h"', '')).toThrow('private header');
  expect(() => check('', 'UAPKG_REFLECTED(USecret)* Internal;')).toThrow('is private');
  const duplicate = validateShardCpp(
    'include/reflection/reflection.h',
    header + 'UCLASS() class UAPKG_EXPORT UOther {};',
    runtime,
  )!;
  expect(() => validateReflectionHeaders([secret, duplicate])).toThrow('path conflicts');
});

it.each([
  ['#if WITH_EDITOR', '"uapkg/deps/@acme/inventory/Item.h"'],
  ['#ifdef DEBUG', '<uapkg/deps/foo/shard.h>'],
  ['#ifndef INVENTORY_H\n#define INVENTORY_H', '"uapkg/inventory.h"'],
  ['#if 0', '"uapkg/reflection/Inventory.h"'],
  ['#if FIRST\n#elif OTHER', '"uapkg/@acme/inventory/Item.h"'],
  ['#if FIRST\n#else', '"uapkg/deps/example/shard.h"'],
  ['#if FIRST\n#ifdef SECOND\n#endif', '"uapkg/deps/other/shard.h"'],
  ['# /* gap */ ifdef DEBUG', '"./uapkg/deps/@acme/inventory/Item.h"'],
])('preserves literal includes under %s', (prefix, include) => {
  const source = prefix + '\n  # include /* dependency */ ' + include + '\n#endif';
  expect(() => validateShardCpp('src/Example.cpp', source, runtime)).not.toThrow();
  if (!source.includes('uapkg/reflection/'))
    expect(() => validateShardCpp('src/Example.cpp', source, embedded)).not.toThrow();
});

it('allows conditional code and engine includes without mistaking comments, literals or macro bodies for directives', () => {
  const source = [
    '#pragma once',
    '/* #if OFF */',
    '// #ifdef OFF',
    'auto text = R"example(',
    '#if OFF',
    '#include "uapkg/missing.h"',
    ')example";',
    '#define STRINGIFY(if) \\',
    '   #if',
    '#if WITH_EDITOR',
    '#include "CoreMinimal.h"',
    '#include "third-party/uapkg/example.h"',
    '#include <uapkg-other/example.h>',
    '/* #include "uapkg/unused.h" */',
    '// continued \\',
    '#include "uapkg/unused.h"',
    'auto message = "#include <uapkg/example.h>";',
    '#endif',
    '#include "uapkg/deps/foo/shard.h"',
    '#if WITH_EDITOR',
    'using Item = deps::pkg::foo::FItem;',
    '#endif',
  ].join('\n');
  expect(validateShardCpp('include/Other.hpp', source, runtime)).toBeUndefined();
});

it('recognizes simple literal include macros without guessing the value of unrelated or redefined macros', () => {
  const definition = '#define ITEM_HEADER "uapkg/deps/inventory/Item.h"\n';
  const block = '#if WITH_EDITOR\n#include ITEM_HEADER\n#endif';
  const check = (prefix: string) => validateShardCpp('src/Item.cpp', prefix + block, embedded);
  expect(() => check(definition)).toThrow(
    'src/Item.cpp:3: Macro-generated uapkg include. Use #include "uapkg/deps/inventory/Item.h"',
  );
  expect(check('')).toBeUndefined();
  expect(check(definition + '#undef ITEM_HEADER\n')).toBeUndefined();
  expect(check(definition + '#undef ITEM_HEADER\n#define ITEM_HEADER <memory>\n')).toBeUndefined();
  expect(check('#if OTHER\n' + definition + '#endif\n')).toBeUndefined();
});
