export function withReflectedNames(source: string, id: string, mode: 'native' | 'index') {
  // Constructors and destructors must spell the concrete class name, even through a type alias.
  const concrete = mode === 'index' ? 'Type' : 'UAPKG_REFLECTED_' + id + '_##Type';
  return (
    '#pragma push_macro("UAPKG_REFLECTED")\n#undef UAPKG_REFLECTED\n#define UAPKG_REFLECTED(Type) ' +
    concrete +
    '\n' +
    source +
    '#pragma pop_macro("UAPKG_REFLECTED")\n'
  );
}
