import { lifecycleModuleRules, lifecyclePlugin } from '#installer/shards/lifecycle/Bootstrap.ts';
import { lifecycleFields, lifecycleRules } from '#installer/shards/lifecycle/Rules.ts';
import { liveCodingRules } from '#installer/shards/ShardLiveCoding.ts';
import {
  reflectionRules,
  headerHashes,
  checkHeader,
  missingHeaders,
  skipReflection,
} from '#installer/shards/experimental/runtime-reflection/Rules.ts';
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

    static bool TryIndex(ModuleRules owner, DirectoryReference project, List<string> ids, ref string include)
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

export function shardRules(
  plan?: ShardIndexPlan | string,
  reflection = false,
  bootstrap: 'none' | 'ordinary' | 'callbacks' = 'none',
): Record<string, string> {
  const lifecycle = bootstrap !== 'none';
  const callbacks = bootstrap === 'callbacks';
  return {
    ...(lifecycle ? lifecyclePlugin(callbacks) : {}),
    'UapkgShardRules.uplugin':
      JSON.stringify(
        {
          FileVersion: 3,
          Version: 1,
          VersionName: '1',
          FriendlyName: 'uapkg shard build rules',
          EnabledByDefault: lifecycle,
          ...(lifecycle && {
            Modules: [{ Name: 'UapkgShardRules', Type: 'Runtime', LoadingPhase: 'EarliestPossible' }],
          }),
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
${lifecycle ? 'using Microsoft.Extensions.Logging;\n' : ''}using UnrealBuildTool;
${lifecycle ? lifecycleModuleRules(callbacks) : ''}
public static class Uapkg
{
    // Index the map once per build target. Check only the source trees selected for this build.
    sealed class Graph
    {
        readonly HashSet<string> Checked = new();
        public readonly Dictionary<DirectoryReference, JsonObject> Consumers = new();
        public readonly JsonObject Nodes;
        public readonly DirectoryReference Project;
        public readonly FileReference Map;
${lifecycle ? lifecycleFields : ''}

        public Graph(ReadOnlyTargetRules target)
        {
            Project = target.ProjectFile?.Directory
                ?? throw new BuildException("uapkg shards require an Unreal project.");
            Map = FileReference.Combine(Project, ".uapkg", "${typeof plan === 'string' ? 'bindings' : 'state'}", "shards", "bindings.json");
            if (!FileReference.Exists(Map))
                throw new BuildException($"Missing uapkg bindings at {Map}. Run 'uapkg install' from {Project}.");
            var data = JsonObject.Read(Map);
            Nodes = data.GetObjectField("nodes");
            foreach (var entry in data.GetObjectArrayField("consumers"))
                Consumers.Add(DirectoryReference.Combine(Project, entry.GetStringField("directory")), entry);
        }

        public void CheckSources(ModuleRules owner, string id)
        {
            if (!Checked.Add(id)) return;
            var node = Nodes.GetObjectField(id);
            var package = node.GetStringField("name") + "@" + node.GetStringField("version");
            var root = DirectoryReference.Combine(Project, node.GetStringField("directory")).FullName;
            var expected = new SortedSet<string>(node.GetStringArrayField("sources"), StringComparer.Ordinal);
            var runtime = node.GetStringField("shardType") == "runtime";
${reflection ? headerHashes : ''}            var headers = node.TryGetObjectField("publicHashes", out var api)
                ? new HashSet<string>(api.KeyNames, StringComparer.Ordinal) : new HashSet<string>();
            var added = new SortedSet<string>(StringComparer.Ordinal);
            var context = $"uapkg shard {package} ({id}) used by module '{owner.Name}' at {root}";
            if (!File.Exists(Path.Combine(root, "include", "shard.h")))
                throw new BuildException($"{context} is missing include/shard.h. Restore the entry header and run 'uapkg install'.");
            var pending = new Stack<string>();
            var sources = Path.Combine(root, "src");
            if (Directory.Exists(sources)) pending.Push(sources);
            if (runtime) pending.Push(Path.Combine(root, "include"));
            while (pending.Count > 0)
            {
                var dir = pending.Pop();
                if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0)
                    throw new BuildException($"{context} contains an unsupported directory link at {dir}.");
                foreach (var file in Directory.EnumerateFileSystemEntries(dir))
                {
                    if (Directory.Exists(file)) pending.Push(file);
                    else if (runtime && !file.EndsWith(".cpp", StringComparison.Ordinal))
                    {
                        var path = Path.GetRelativePath(root, file).Replace(Path.DirectorySeparatorChar, '/');
                        if (path.StartsWith("include/", StringComparison.Ordinal)${reflection ? skipReflection : ''})
                        {
                            if (!System.Text.RegularExpressions.Regex.IsMatch(path, @"[.](h|hpp|hh|hxx|inc|inl|ipp)$", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) continue;
                            if (!headers.Remove(path) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0 ||
                                !String.Equals(api!.GetStringField(path), Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(file))), StringComparison.OrdinalIgnoreCase))
                                throw new BuildException($"Changed public header for {context} at {path}. Run 'uapkg sync' and rebuild.");
                            owner.ExternalDependencies.Add(file);
                            continue;
                        }
${reflection ? checkHeader : ''}                    }
                    else if (file.EndsWith(".cpp", StringComparison.Ordinal))
                    {
                        var path = Path.GetRelativePath(root, file).Replace(Path.DirectorySeparatorChar, '/');
                        if (!expected.Remove(path)) added.Add(path);
                    }
                }
            }
            if (headers.Count != 0)
                throw new BuildException($"Missing public headers for {context}: {String.Join(", ", headers)}. Run 'uapkg sync' and rebuild.");
${reflection ? missingHeaders : ''}            if (added.Count != 0 || expected.Count != 0)
            {
                string changes = (added.Count > 0 ? $" Added: {String.Join(", ", added)}." : "") +
                                 (expected.Count > 0 ? $" Removed: {String.Join(", ", expected)}." : "");
                throw new BuildException($"{context} has stale source bindings.{changes} Run 'uapkg sync' from {Project} and rebuild.");
            }
        }
    }

    sealed class Selection
    {
        public readonly HashSet<string> Shards = new();
        public readonly HashSet<string> Imported = new();
${lifecycle ? '        public readonly HashSet<string> Lifecycle = new();' : ''}
        readonly HashSet<string> Modules = new(StringComparer.OrdinalIgnoreCase);
        readonly HashSet<string> Dynamic = new(StringComparer.OrdinalIgnoreCase);
        string Origin = "";
        int PublicCount, PrivateCount, DynamicCount;

        public void From(JsonObject node)
        {
            Origin = $" (shard {node.GetStringField("name")}@{node.GetStringField("version")}, {node.GetStringField("directory")}/uapkg.json)";
        }

        bool Register(ModuleRules owner, string module, bool loadDynamically)
        {
            if ((loadDynamically ? Modules : Dynamic).Contains(module))
                throw new BuildException($"Module '{owner.Name}' cannot both link and dynamically load '{module}' for this target{Origin}. Check its Build.cs and the selected shards' build settings.");
            if (!(loadDynamically ? Dynamic : Modules).Add(module)) return false;
            if (Origin.Length != 0)
            {
                try { owner.GetModuleDirectory(module); }
                catch (UnrealBuildBase.CompilationResultException)
                {
                    throw new BuildException($"Unreal module '{module}' required by '{owner.Name}'{Origin} is unavailable on {owner.Target.Platform} {owner.Target.Type}. Check the module name, plugin availability and target conditions. Run 'uapkg install' after changing the manifest.");
                }
            }
            return true;
        }

        public void ReadDependencies(ModuleRules owner, bool manual = false)
        {
            if (manual) Origin = "";
            // Include additions the author made between calls, without rescanning a large dependency graph.
            while (PublicCount < owner.PublicDependencyModuleNames.Count)
                Register(owner, owner.PublicDependencyModuleNames[PublicCount++], false);
            while (PrivateCount < owner.PrivateDependencyModuleNames.Count)
                Register(owner, owner.PrivateDependencyModuleNames[PrivateCount++], false);
            while (DynamicCount < owner.DynamicallyLoadedModuleNames.Count)
                Register(owner, owner.DynamicallyLoadedModuleNames[DynamicCount++], true);
        }

        public void Link(ModuleRules owner, string[] modules)
        {
            foreach (var module in modules)
                if (Register(owner, module, false)) owner.PrivateDependencyModuleNames.Add(module);
        }

        public void ApplyEmbedded(ModuleRules owner, JsonObject rule)
        {
            if (rule.TryGetStringArrayField("privateDependencyModuleNames", out var linked))
                Link(owner, linked);
            if (rule.TryGetStringArrayField("dynamicallyLoadedModuleNames", out var loaded))
                foreach (var module in loaded)
                    if (Register(owner, module, true)) owner.DynamicallyLoadedModuleNames.Add(module);
        }
    }

    static readonly ConditionalWeakTable<ReadOnlyTargetRules, Graph> Bindings = new();
    static readonly ConditionalWeakTable<ModuleRules, Selection> Selected = new();
${indexRules(plan)}
    static Graph LoadGraph(ModuleRules owner)
    {
        var graph = Bindings.GetValue(owner.Target, target => new Graph(target));
        if (!owner.ExternalDependencies.Contains(graph.Map.FullName))
            owner.ExternalDependencies.Add(graph.Map.FullName);
        return graph;
    }

    // Use the same target test for runtime and embedded build settings.
    static IEnumerable<JsonObject> ActiveRules(ReadOnlyTargetRules target, JsonObject node)
    {
        if (!node.TryGetObjectArrayField("conditions", out var conditions)) yield break;
        // Matches UBT's WITH_DEV_AUTOMATION_TESTS. WithAutomationTests also includes performance tests.
        bool devTests = !target.bForceDisableAutomationTests && (target.bForceCompileDevelopmentAutomationTests ||
            (target.Configuration != UnrealTargetConfiguration.Test && target.Configuration != UnrealTargetConfiguration.Shipping));
        foreach (var rule in conditions)
        {
            if (rule.TryGetStringField("target", out var kind) && kind != target.Type.ToString()) continue;
            if (rule.TryGetStringField("platform", out var platform) && !String.Equals(platform, target.Platform.ToString(), StringComparison.OrdinalIgnoreCase)) continue;
            if (rule.TryGetStringField("configuration", out var config) && config != target.Configuration.ToString()) continue;
            if (rule.TryGetBoolField("withEditor", out var editor) && editor != target.bCompileAgainstEditor) continue;
            if (rule.TryGetBoolField("withDevAutomationTests", out var tests) && tests != devTests) continue;
            yield return rule;
        }
    }

${reflection ? reflectionRules : ''}
${lifecycle ? liveCodingRules + lifecycleRules : ''}
    static void ImportPublic(ModuleRules owner, Selection selected, JsonObject node)
    {
        foreach (var rule in ActiveRules(owner.Target, node))
        {
            if (rule.TryGetStringArrayField("publicDependencyModuleNames", out var modules))
                selected.Link(owner, modules);
${reflection ? '            if (ExposesReflection(rule)) selected.Link(owner, new[] { "CoreUObject" });' : ''}
        }
    }

    // Only the target knows which relationships are active. A runtime consumer
    // imports the public subset, whereas the owner also compiles private code.
    static IEnumerable<string> ActiveChildren(ModuleRules owner, Graph graph, string id, bool publicOnly, bool inspect = false)
    {
        var node = graph.Nodes.GetObjectField(id);
        if (!node.TryGetObjectField("build", out var build)) yield break;
        var members = new Dictionary<string, bool>(StringComparer.Ordinal);
        void Add(JsonObject rule, bool exposed)
        {
            if (!rule.TryGetStringArrayField(exposed ? "publicShards" : "privateShards", out var names)) return;
            foreach (string name in names)
                if (!members.TryAdd(name, exposed))
                    throw new BuildException($"Overlapping shard rules for '{name}' in {node.GetStringField("name")} on {owner.Target.Platform} {owner.Target.Type}. Check build.conditions.");
        }
        Add(build, true);
        Add(build, false);
        foreach (var rule in ActiveRules(owner.Target, build))
        {
            Add(rule, true);
            Add(rule, false);
        }
        foreach (var child in node.GetStringArrayField("dependencies"))
        {
            var dependency = graph.Nodes.GetObjectField(child);
            if (!members.TryGetValue(dependency.GetStringField("name"), out var exposed) || (publicOnly && !exposed)) continue;
            if (inspect) { yield return child; continue; }
            string visibility = exposed ? "PUBLIC" : "PRIVATE";
            owner.PrivateDefinitions.Add($"UAPKG_{visibility}_{id}_{child}=1");
            if (exposed && !publicOnly && node.GetStringField("shardType") == "runtime")
                owner.PublicDependencyModuleNames.Add(dependency.GetStringArrayField("modules")[0]);
            yield return child;
        }
    }

    public static void ConfigureRuntime(ModuleRules owner, string id, Func<DirectoryReference, bool> addDirectory)
    {
${lifecycle ? '        ConfigureLiveCoding(owner, false);\n' : ''}        var graph = LoadGraph(owner);
        graph.CheckSources(owner, id);
        var runtime = graph.Nodes.GetObjectField(id);
        if (runtime.TryGetObjectField("build", out var build))
        {
            foreach (var rule in ActiveRules(owner.Target, build))
            {
                if (rule.TryGetStringArrayField("publicDependencyModuleNames", out var exposed))
                    owner.PublicDependencyModuleNames.AddRange(exposed);
                if (rule.TryGetStringArrayField("privateDependencyModuleNames", out var linked))
                    owner.PrivateDependencyModuleNames.AddRange(linked);
                if (rule.TryGetStringArrayField("dynamicallyLoadedModuleNames", out var dynamicNames))
                    owner.DynamicallyLoadedModuleNames.AddRange(dynamicNames);
                if (rule.TryGetStringArrayField("privateDefinitions", out var definitions))
                    owner.PrivateDefinitions.AddRange(definitions);
            }
${reflection ? '            if (runtime.TryGetObjectField("reflectionHashes", out _)) ConfigureReflection(owner, graph, id, build, addDirectory);' : ''}
        }
        var selected = new Selection();
        selected.From(runtime);
        var ids = new List<string>();
        foreach (var child in ActiveChildren(owner, graph, id, false))
            if (selected.Shards.Add(child)) ids.Add(child);
        selected.ReadDependencies(owner);
        Expand(owner, graph, selected, ids);
${
  plan
    ? `        var include = "";
        var viewIds = new List<string> { id };
        viewIds.AddRange(ids);
        var browsing = owner.Target.bGenerateProjectFiles && TryIndex(owner, graph.Project, viewIds, ref include);
        if (browsing)
        {
            owner.PrivateDefinitions.Add("UAPKG_INDEX_RUNTIME=1");
            owner.PrivateIncludePaths.Add(include);
        }
`
    : ''
}        Compile(owner, addDirectory, graph, selected, ids, ${plan ? 'browsing' : 'false'});
    }

    // Embedded dependencies belong to this module. Each runtime starts its own selection.
    static void Expand(ModuleRules owner, Graph graph, Selection selected, List<string> ids)
    {
        for (int i = 0; i < ids.Count; ++i)
        {
            var node = graph.Nodes.GetObjectField(ids[i]);
            if (node.GetStringField("shardType") == "runtime") continue;
            foreach (var child in ActiveChildren(owner, graph, ids[i], false))
                if (selected.Shards.Add(child)) ids.Add(child);
        }
    }

    public static void AddShards(ModuleRules owner, Func<DirectoryReference, bool> addDirectory, params string[] names)
    {
        if (names.Length == 0)
            throw new BuildException($"Uapkg.AddShards in {owner.Name}.Build.cs requires at least one direct shard name.");
        foreach (var name in names) AddShard(owner, name, addDirectory);
    }

    public static void AddShard(ModuleRules owner, string name, Func<DirectoryReference, bool> addDirectory)
    {
        var graph = LoadGraph(owner);
        var project = graph.Project;
        var consumer = owner.IsPlugin ? new DirectoryReference(owner.PluginDirectory) : project;
        if (!graph.Consumers.TryGetValue(consumer, out var entry) || !entry.GetObjectField("shards").TryGetStringField(name, out var direct))
            throw new BuildException($"No uapkg shard '{name}' is bound to {consumer} for {owner.Name}.Build.cs. Declare it under dependencies in {Path.Combine(consumer.FullName, "uapkg.json")} and run 'uapkg install'. Use the package name, not a C++ alias or transitive dependency.");

        // Visit each selected edge once per module, even when several AddShard calls form a diamond.
        var selected = Selected.GetOrCreateValue(owner);
        selected.ReadDependencies(owner, manual: true);
        var first = selected.Shards.Add(direct);
${lifecycle ? '        SelectLifecycle(owner, graph, direct, selected);' : ''}
        var ids = new List<string> { direct };
        if (first) Expand(owner, graph, selected, ids);

        // A consumer can include only its direct dependency's public facade.
        var facade = entry.TryGetObjectField("facades", out var facades) && facades.TryGetStringField(name, out var folder)
            ? folder : "include";
        var include = Path.Combine(graph.Map.Directory.FullName, direct, facade);${plan ? '\n        var browsing = owner.Target.bGenerateProjectFiles && TryIndex(owner, project, ids, ref include);' : ''}
        if (!owner.PrivateIncludePaths.Contains(include))
            owner.PrivateIncludePaths.Add(include);
        var lifecyclePath = Path.Combine(graph.Map.Directory.FullName, "lifecycle");
        owner.PrivateIncludePaths.Remove(lifecyclePath);
        owner.PrivateIncludePaths.Add(lifecyclePath);
        if (first) Compile(owner, addDirectory, graph, selected, ids, ${plan ? 'browsing' : 'false'});
    }

    // UBT propagates headers across public edges, but modular builds still need
    // direct import libraries. Do not grant a facade or embedded sources here.
    static void LinkRuntime(ModuleRules owner, Graph graph, Selection selected, string id)
    {
        var todo = new Stack<string>();
        todo.Push(id);
        while (todo.Count != 0)
        {
            var key = todo.Pop();
            if (!selected.Imported.Add(key)) continue;
            var node = graph.Nodes.GetObjectField(key);
            selected.From(node);
            selected.Link(owner, node.GetStringArrayField("modules"));
            if (node.TryGetObjectField("build", out var build)) ImportPublic(owner, selected, build);
            foreach (var child in ActiveChildren(owner, graph, key, true)) todo.Push(child);
        }
    }

    static void Compile(ModuleRules owner, Func<DirectoryReference, bool> addDirectory, Graph graph,
                        Selection selected, List<string> ids, bool browsing)
    {
        var imports = browsing
            ? Path.Combine(graph.Project.FullName, ".uapkg", "state", "i", "imports")
            : Path.Combine(graph.Map.Directory.FullName, "imports");
        if (Directory.Exists(imports) && !owner.PrivateIncludePaths.Contains(imports)) owner.PrivateIncludePaths.Add(imports);
        foreach (var id in ids)
        {
            graph.CheckSources(owner, id);
            owner.PrivateDefinitions.Add($"UAPKG_SHARD_NS_{id}=uapkg_shard_{owner.Name}_{id}");
            var node = graph.Nodes.GetObjectField(id);
            selected.From(node);
            if (node.TryGetStringArrayField("modules", out _))
            {
                LinkRuntime(owner, graph, selected, id);
                continue;
            }
            if (node.TryGetObjectField("build", out var settings))
            {
                selected.ApplyEmbedded(owner, settings);
                foreach (var rule in ActiveRules(owner.Target, settings))
                    selected.ApplyEmbedded(owner, rule);
            }
            if (browsing) continue;
            var src = DirectoryReference.Combine(graph.Map.Directory, id, "src");
            if (!DirectoryReference.Exists(src))
            {
                if (Array.Exists(node.GetStringArrayField("sources"), path => path.StartsWith("src/", StringComparison.Ordinal)))
                    throw new BuildException($"Missing generated sources for {node.GetStringField("name")}@{node.GetStringField("version")} in module '{owner.Name}' at {src}. Run 'uapkg install'.");
                continue;
            }
            // Keep original sources separate in unity builds. CXX has its own bit, CC also clears Cpp on UE 5.7.
            owner.UnityFileTypes &= ~ModuleRules.UnityFileType.CXX;
            if (!addDirectory(src))
                throw new BuildException($"Cannot add uapkg shard sources at {src} for {node.GetStringField("name")}@{node.GetStringField("version")} in '{owner.Name}'. Run 'uapkg sync' and check the directory.");
        }
    }
}
`,
  };
}
