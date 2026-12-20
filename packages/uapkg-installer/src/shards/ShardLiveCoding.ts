/**
 * MSVC image versions are two unsigned 16-bit numbers. Keep the high bit set
 * to avoid ordinary version ranges. Sort first so a tie depends only on the
 * set of distinct runtime IDs, never on graph traversal, paths or build time.
 */
export function editorImageVersions(ids: ReadonlySet<string>) {
  const versions = new Map<string, string>();
  const used = new Set<number>();
  for (const id of [...ids].sort()) {
    let value = Number.parseInt(id.slice(0, 8), 16) & 0x7fffffff;
    while (used.has(value)) value = (value + 1) & 0x7fffffff;
    used.add(value);
    versions.set(id, [0x8000 + (value >>> 16), value & 0xffff].join('.'));
  }
  return versions;
}

// Evaluate the same guards for the bootstrap and each generated runtime.
// Only the bootstrap reports unsupported options, once per build target.
export const liveCodingRules = String.raw`
    static void ConfigureLiveCoding(ModuleRules owner, bool bootstrap)
    {
        var target = owner.Target;
        if (target.Platform != UnrealTargetPlatform.Win64 || target.Type != TargetType.Editor ||
            !target.bWithLiveCoding || target.LinkType != TargetLinkType.Modular || target.bGenerateProjectFiles)
            return;

        var windows = target.WindowsPlatform;
        var options = target.AdditionalLinkerArguments + " " + windows.AdditionalLinkerOptions;
        string reason = "";
        if (!windows.Compiler.IsMSVC() || windows.bAllowRadLinker)
            reason = "the toolchain is outside the supported MSVC/link.exe configuration";
        else if (!String.IsNullOrEmpty(windows.ModuleDefinitionFile) ||
            System.Text.RegularExpressions.Regex.IsMatch(options, @"(?i)(?:^|[\s""])(?:[-/](?:version|def):|@)"))
            reason = "the project supplies an image version, module definition or linker response file";

        if (bootstrap)
        {
            owner.PrivateDefinitions.Add("UAPKG_CHECK_LIVE_CODING_IMAGES=1");
            if (reason.Length != 0)
                target.Logger.LogWarning("uapkg: Live Coding DLL collision protection is disabled because {Reason}. If a runtime edit is ignored, close the Editor, rebuild and reopen the project.", reason);
        }
        if (reason.Length == 0) owner.PrivateDefinitions.Add("UAPKG_SET_EDITOR_IMAGE_VERSION=1");
    }
`;

// Mirror UE 5.7's Windows LiveCoding/Private/External/LC_Executable.h
// equal_to<executable::Header>. The loader can relocate ImageBase in memory.
// Read disk headers only when two loaded modules share an image version.
export const liveCodingChecks = `
#if defined(UAPKG_CHECK_LIVE_CODING_IMAGES)
    TMultiMap<uint32, FName> ImageVersions;
    struct FImageKey
    {
        int64 Size = -1;
        IMAGE_NT_HEADERS64 Header{};
    };
    TMap<FName, FImageKey> ImageKeys;
    bool WarnedAboutLinker = false;

    void ReadImageKey(FName Name)
    {
        if (ImageKeys.Contains(Name)) return;
        FImageKey& Key = ImageKeys.Add(Name);
        const FString Path = FModuleManager::Get().GetModuleFilename(Name);
        TUniquePtr<FArchive> File(IFileManager::Get().CreateFileReader(*Path, FILEREAD_Silent));
        IMAGE_DOS_HEADER Dos{};
        if (!File || File->TotalSize() < int64(sizeof(Dos))) return;
        File->Serialize(&Dos, sizeof(Dos));
        if (File->IsError() || Dos.e_magic != IMAGE_DOS_SIGNATURE || Dos.e_lfanew < 0 ||
            int64(Dos.e_lfanew) + int64(sizeof(Key.Header)) > File->TotalSize()) return;
        File->Seek(Dos.e_lfanew);
        File->Serialize(&Key.Header, sizeof(Key.Header));
        if (!File->IsError() && Key.Header.Signature == IMAGE_NT_SIGNATURE) Key.Size = File->TotalSize();
    }

    void CheckLiveCodingImage(FName Name)
    {
        const FString Path = FModuleManager::Get().GetModuleFilename(Name);
        const auto* Base = reinterpret_cast<const uint8*>(::GetModuleHandleW(*FPaths::GetCleanFilename(Path)));
        if (!Base) return;
        const auto* Dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(Base);
        const auto* Header = reinterpret_cast<const IMAGE_NT_HEADERS64*>(Base + Dos->e_lfanew);
        const auto& Image = Header->OptionalHeader;
        const uint32 Version = (uint32(Image.MajorImageVersion) << 16) | Image.MinorImageVersion;
#if defined(UAPKG_SET_EDITOR_IMAGE_VERSION)
        if (!(Version & 0x80000000u) && !WarnedAboutLinker)
        {
            WarnedAboutLinker = true;
            UE_LOG(LogTemp, Warning, TEXT("uapkg: %s (%s) is missing its Live Coding image version. Check for ignored /VERSION directives or stale binaries. Close the Editor and rebuild."),
                Packages.FindChecked(Name), *Name.ToString());
        }
#endif
        for (auto It = ImageVersions.CreateConstKeyIterator(Version); It; ++It)
        {
            const FName Other = It.Value();
            ReadImageKey(Name);
            ReadImageKey(Other);
            const auto& Current = ImageKeys.FindChecked(Name);
            const auto& Previous = ImageKeys.FindChecked(Other);
            if (Current.Size < 0 || Current.Size != Previous.Size ||
                FMemory::Memcmp(&Current.Header, &Previous.Header, sizeof(IMAGE_NT_HEADERS64)) != 0) continue;
            UE_LOG(LogTemp, Warning, TEXT("uapkg: Live Coding DLL identity collision between %s (%s) and %s (%s). Live edits may be ignored. Close the Editor, rebuild and reopen the project. Check custom linker options if this persists."),
                Packages.FindChecked(Other), *Other.ToString(), Packages.FindChecked(Name), *Name.ToString());
            break;
        }
        ImageVersions.Add(Version, Name);
    }
#endif
`;
