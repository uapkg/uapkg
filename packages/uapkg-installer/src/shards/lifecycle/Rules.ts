// GenerateHeaderFuncs runs after UBT constructs the modules for this target.
// Collect actual AddShard calls, including conditional calls and private edges,
// without reading C# source or depending on module construction order.
export const lifecycleFields = `
        public readonly SortedDictionary<string, List<string>> Plans = new(StringComparer.Ordinal);
`;

export const lifecycleRules = `
    static void SelectLifecycle(ModuleRules owner, Graph graph, string direct, Selection selected)
    {
        var pending = new Stack<(string Id, bool Finish)>();
        pending.Push((direct, false));
        while (pending.Count > 0)
        {
            var (id, finish) = pending.Pop();
            if (!finish)
            {
                if (!selected.Lifecycle.Add(id)) continue;
                pending.Push((id, true));
                foreach (var child in ActiveChildren(owner, graph, id, false, inspect: true))
                    pending.Push((child, false));
                continue;
            }
            var node = graph.Nodes.GetObjectField(id);
            if (node.GetStringField("shardType") != "runtime") continue;
            var module = node.GetStringArrayField("modules")[0];
            owner.PrivateDefinitions.Add("UAPKG_START_" + module + "=1");
            if (!graph.Plans.TryGetValue(owner.Name, out var ids))
                graph.Plans.Add(owner.Name, ids = new List<string>());
            ids.Add(id);
        }
    }

    public static void ConfigureLifecycle(ModuleRules owner)
    {
        ConfigureLiveCoding(owner, true);
        var graph = LoadGraph(owner);
        owner.PrivateIncludePaths.Add(Path.Combine(graph.Map.Directory.FullName, "lifecycle"));
        owner.GenerateHeaderFuncs.Add(("Uapkg", (_, directory) =>
        {
            var lines = new System.Text.StringBuilder();
            foreach (var (consumer, ids) in graph.Plans)
            {
                if (!System.Text.RegularExpressions.Regex.IsMatch(consumer, @"\\A[A-Za-z0-9_]+\\z"))
                    throw new BuildException($"Invalid uapkg lifecycle consumer name '{consumer}'.");
                lines.Append("Register(TEXT(\\"").Append(consumer).Append("\\"), {");
                foreach (var id in ids)
                {
                    var node = graph.Nodes.GetObjectField(id);
                    var module = node.GetStringArrayField("modules")[0];
                    var label = node.GetStringField("name") + "@" + node.GetStringField("version");
                    // The binding map is editable. Never splice arbitrary text into a C++ literal.
                    if (!System.Text.RegularExpressions.Regex.IsMatch(label, @"\\A[A-Za-z0-9@/_.+-]+\\z"))
                        throw new BuildException($"Invalid lifecycle package for '{consumer}'. Run 'uapkg install'.");
                    if (!System.Text.RegularExpressions.Regex.IsMatch(module, @"\\AUapkgRt_[a-f0-9]{16}\\z"))
                        throw new BuildException($"Invalid uapkg runtime identity '{module}'. Run 'uapkg install'.");
                    bool callbacks = node.TryGetBoolField("lifecycle", out var enabled) && enabled;
                    lines.Append("{TEXT(\\"").Append(module).Append("\\"), TEXT(\\"").Append(label).Append("\\"), ")
                         .Append(callbacks ? "true" : "false").Append("},");
                }
                lines.AppendLine("});");
            }
            var path = Path.Combine(directory.FullName, "UapkgConsumers.inl");
            var text = lines.ToString();
            if (!File.Exists(path) || File.ReadAllText(path) != text) File.WriteAllText(path, text);
        }));
    }
`;
