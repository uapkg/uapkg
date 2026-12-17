import { expect, it } from 'vite-plus/test';
import { reflectionHeader, validateShardCpp } from '../src/index.ts';

const runtime = { shardType: 'runtime' } as const;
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
])('keeps %s private to runtime reflection headers', (macro) => {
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
  expect(() => parse('VMODULE() namespace Example {}')).toThrow('Verse');
  expect(() => parse('#include "Other.h"\nUSTRUCT() struct FData {};')).toThrow('last include');
  expect(() => validateShardCpp(reflectionHeader, 'USTRUCT() struct FValue {};', runtime)).toThrow(
    'reflection.generated.h',
  );
});
