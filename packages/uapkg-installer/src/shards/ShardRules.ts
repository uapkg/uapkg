import type { ShardIndexPlan } from '#installer/shards/ShardIndexPlan.ts';

// Vendored rules are byte-identical across checkouts. Only project file generation
// consults the local map, and only if it describes this native graph at this path.
function portableViews(graph: string) {
  return `
    static readonly ConditionalWeakTable<ReadOnlyTargetRules, JsonObject> Views = new();

    static bool IsKey(string value)
    {
        if (value.Length < 12 || value.Length > 64) return false;
        foreach (char c in value)
            if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return false;
        return true;
    }

    static bool TryView(ModuleRules owner, DirectoryReference project, out string view, out JsonObject keys)
    {
        var views = Views.GetValue(owner.Target, _ =>
        {
            var file = FileReference.Combine(project, ".uapkg", "state", "shard-index", "views.json");
            if (JsonObject.TryRead(file, out var map)
                && map.TryGetStringField("graph", out var graph) && graph == "${graph}"
                && map.TryGetStringField("project", out var directory)
                && String.Equals(directory, project.FullName, Path.DirectorySeparatorChar == '\\\\'
                    ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)
                && map.TryGetObjectField("views", out var entries))
                return entries;
            return new JsonObject();
        });
        const string prefix = "UapkgIndex_";
        if (views.TryGetObjectField(owner.Name, out var entry)
            && entry.TryGetStringField("name", out var name)
            && name.StartsWith(prefix, StringComparison.Ordinal) && IsKey(name.Substring(prefix.Length))
            && entry.TryGetObjectField("keys", out var aliases))
        {
            view = name;
            keys = aliases;
            return true;
        }
        view = "";
        keys = new JsonObject();
        return false;
    }
`;
}

function inlineViews(plan: ShardIndexPlan) {
  const modules: string[] = [];
  const keys: string[] = [];
  // Only validated Unreal identifiers and hex keys enter C# source. Resolve paths from the project at use time.
  for (const [owner, view] of plan.views) {
    modules.push(`        { "${owner}", "${view.name}" },`);
    for (const [id, key] of Object.entries(view.keys)) keys.push(`        { ("${owner}", "${id}"), "${key}" },`);
  }
  return `
    static readonly Dictionary<string, string> Views = new()
    {
${modules.join('\n')}
    };
    static readonly Dictionary<(string, string), string> Keys = new()
    {
${keys.join('\n')}
    };
`;
}

function indexRules(plan?: ShardIndexPlan | string) {
  if (!plan)
    return `
    // UBT may still compile stale generated rules if a user replaced the managed project link with a copy.
    public static void ConfigureIndex(ModuleRules index, string name) { }
`;
  const portable = typeof plan === 'string';
  const view = portable
    ? 'TryView(owner, project, out var view, out var keys)'
    : 'Views.TryGetValue(owner.Name, out var view)';
  const missingKey = portable
    ? '!keys.TryGetStringField(id, out var key) || !IsKey(key)'
    : '!Keys.TryGetValue((owner.Name, id), out var key)';
  return `${portable ? portableViews(plan) : inlineViews(plan)}
    static readonly ConditionalWeakTable<ReadOnlyTargetRules, Dictionary<string, ModuleRules>> Owners = new();

    static bool TryIndex(ModuleRules owner, DirectoryReference project, string[] ids, ref string include)
    {
        if (!${view}
            || !File.Exists(Path.Combine(project.FullName, "Source", "UapkgIndex", view, view + ".Build.cs")))
            return false;
        var root = Path.Combine(project.FullName, ".uapkg", "state", "i");
        var dir = "";
        foreach (var id in ids)
        {
            if (${missingKey}
                || !File.Exists(Path.Combine(root, key, "binding.h"))
                || !File.Exists(Path.Combine(root, key, "s", "include", "shard.h")))
                return false;
            if (id == ids[0]) dir = Path.Combine(root, key, "include");
        }
        if (!Directory.Exists(dir)) return false;
        Owners.GetOrCreateValue(owner.Target)[owner.Name] = owner;
        if (!owner.DynamicallyLoadedModuleNames.Contains(view))
            owner.DynamicallyLoadedModuleNames.Add(view);
        include = dir;
        return true;
    }

    public static void ConfigureIndex(ModuleRules index, string name)
    {
        if (!index.Target.bGenerateProjectFiles || !Owners.TryGetValue(index.Target, out var map) || !map.TryGetValue(name, out var owner))
            return;
        // UBT constructs this module after the owner's constructor finishes, including flags set after AddShard.
        foreach (var list in new[] { owner.PublicDefinitions, owner.PrivateDefinitions })
            foreach (var flag in list)
                if (!flag.StartsWith("UE_MODULE_NAME=") && !flag.StartsWith("UE_PLUGIN_NAME="))
                    index.PrivateDefinitions.Add(flag);
        foreach (var path in owner.PublicIncludePaths) if (Path.IsPathFullyQualified(path)) index.PrivateIncludePaths.Add(path);
        foreach (var path in owner.PrivateIncludePaths) if (Path.IsPathFullyQualified(path)) index.PrivateIncludePaths.Add(path);
        index.PrivateDependencyModuleNames.AddRange(owner.PublicDependencyModuleNames);
        index.PrivateDependencyModuleNames.AddRange(owner.PrivateDependencyModuleNames);
        index.PrivateDefinitions.Add(name.ToUpperInvariant() + "_API=");
        index.bUseUnity = false;
    }
`;
}

// UBT compiles project plugin rules even when the plugin is disabled. No runtime
// module or edits inside the consuming plugin are needed.
export function shardRules(plan?: ShardIndexPlan | string): Record<string, string> {
  return {
    'UapkgShardRules.uplugin':
      JSON.stringify(
        {
          FileVersion: 3,
          Version: 1,
          VersionName: '1',
          FriendlyName: 'uapkg shard build rules',
          EnabledByDefault: false,
          CanContainContent: false,
        },
        null,
        2,
      ) + '\n',
    'Source/UapkgShardRules.Build.cs': `// Generated by uapkg. Run uapkg install to refresh shard bindings.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.CompilerServices;
using EpicGames.Core;
using UnrealBuildTool;

public static class Uapkg
{
    // Index the map once per build target. No directory discovery or persistent process cache.
    static readonly ConditionalWeakTable<ReadOnlyTargetRules, Dictionary<DirectoryReference, JsonObject>> Bindings = new();
${indexRules(plan)}
    public static void AddShard(ModuleRules owner, string name, Func<DirectoryReference, bool> addDirectory)
    {
        var project = owner.Target.ProjectFile?.Directory
            ?? throw new BuildException("uapkg shards require an Unreal project.");
        var consumer = owner.IsPlugin ? new DirectoryReference(owner.PluginDirectory) : project;
        var map = FileReference.Combine(project, ".uapkg", "${typeof plan === 'string' ? 'bindings' : 'state'}", "shards", "bindings.json");
        if (!owner.ExternalDependencies.Contains(map.FullName))
            owner.ExternalDependencies.Add(map.FullName);
        var consumers = Bindings.GetValue(owner.Target, _ =>
        {
            var entries = new Dictionary<DirectoryReference, JsonObject>();
            foreach (var entry in JsonObject.Read(map).GetObjectArrayField("consumers"))
                entries.Add(DirectoryReference.Combine(project, entry.GetStringField("directory")), entry.GetObjectField("shards"));
            return entries;
        });
        if (!consumers.TryGetValue(consumer, out var shards) || !shards.TryGetStringArrayField(name, out var ids))
            throw new BuildException($"No uapkg shard '{name}' is bound to {consumer}. Check uapkg.json and run uapkg install.");

        // A consumer can include only its direct dependency's public facade.
        var include = Path.Combine(map.Directory.FullName, ids[0], "include");${plan ? '\n        var browsing = owner.Target.bGenerateProjectFiles && TryIndex(owner, project, ids, ref include);' : ''}
        if (!owner.PrivateIncludePaths.Contains(include))
            owner.PrivateIncludePaths.Add(include);

        foreach (var id in ids)
        {
            var definition = $"UAPKG_SHARD_NS_{id}=uapkg_shard_{owner.Name}_{id}";
            if (owner.PrivateDefinitions.Contains(definition))
                continue; // Diamond dependencies share one instance in this module.
            owner.PrivateDefinitions.Add(definition);${plan ? '\n            if (browsing) continue;' : ''}
            var src = DirectoryReference.Combine(map.Directory, id, "src");
            if (!DirectoryReference.Exists(src))
                continue; // Header-only shard.
            // Keep original sources separate in unity builds. CXX has its own bit, CC also clears Cpp on UE 5.7.
            owner.UnityFileTypes &= ~ModuleRules.UnityFileType.CXX;
            if (!addDirectory(src))
                throw new BuildException($"Cannot add uapkg shard sources at {src}.");
        }
    }
}
`,
  };
}
