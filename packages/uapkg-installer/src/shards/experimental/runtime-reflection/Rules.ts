// Extra UnrealBuildTool methods are emitted only when a runtime opted in.
export const reflectionRules = `
    static bool ExposesReflection(JsonObject rule) =>
        rule.TryGetBoolField("publicReflection", out var exposed) && exposed;

    static void ConfigureReflection(ModuleRules owner, Graph graph, string id, JsonObject build, Func<DirectoryReference, bool> addDirectory)
    {
        bool reflected = false, publicReflection = false;
        foreach (var rule in ActiveRules(owner.Target, build))
        {
            if (rule.TryGetIntegerField("reflectionGroup", out var group))
            {
                var directory = DirectoryReference.Combine(graph.Map.Directory, id, "r" + group);
                if (!addDirectory(directory))
                    throw new BuildException($"Cannot select reflection headers for {owner.Name} at {directory}. Run 'uapkg sync' and rebuild.");
                reflected = true;
                publicReflection |= ExposesReflection(rule);
            }
        }
        if (reflected && !owner.PublicDependencyModuleNames.Contains("CoreUObject"))
        {
            if (publicReflection)
            {
                owner.PrivateDependencyModuleNames.Remove("CoreUObject");
                owner.PublicDependencyModuleNames.Add("CoreUObject");
            }
            else if (!owner.PrivateDependencyModuleNames.Contains("CoreUObject"))
                owner.PrivateDependencyModuleNames.Add("CoreUObject");
        }
    }
`;
export const headerHashes = `            bool enabledReflection = node.TryGetObjectField("reflectionHashes", out var hashes);
            var reflection = enabledReflection ? new HashSet<string>(hashes!.KeyNames, StringComparer.Ordinal) : new HashSet<string>();
`;
export const checkHeader = `                        if (!enabledReflection) continue;
                        if (path != "src/reflection.h" && !((path.StartsWith("src/reflection/", StringComparison.Ordinal) || path.StartsWith("include/reflection/", StringComparison.Ordinal)) && path.EndsWith(".h", StringComparison.Ordinal))) continue;
                        if (!reflection.Remove(path) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0 ||
                            !String.Equals(hashes!.GetStringField(path), Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(file))), StringComparison.OrdinalIgnoreCase))
                            throw new BuildException($"Stale reflection header for {context} at {path}. Run 'uapkg sync' and rebuild.");
                        owner.ExternalDependencies.Add(file);
`;
export const missingHeaders = `            if (reflection.Count != 0)
                throw new BuildException($"Missing reflection headers for {context}: {String.Join(", ", reflection)}. Run 'uapkg sync' and rebuild.");
`;
export const skipReflection = ` &&
                            !(enabledReflection && path.StartsWith("include/reflection/", StringComparison.Ordinal) && path.EndsWith(".h", StringComparison.Ordinal))`;
