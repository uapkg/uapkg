# @uapkg/engine-discovery

Find the Unreal Engine installation associated with a project on Windows, macOS, or Linux. Discovery reads the project descriptor, platform registrations, and engine version files. It works with installed builds and source checkouts.

```ts
import { discoverProjectEngine, formatEngineAgent } from '@uapkg/engine-discovery';

const engine = await discoverProjectEngine(); // Starts at process.cwd().
if (engine.status === 'found') {
  console.log(engine.root, engine.version.branch);
}

const agent = formatEngineAgent(engine); // e.g. "5.7.3/++UE5+Release-5.7"
```

Pass a directory to `discoverProjectEngine(dir)` to start elsewhere. If you already have a descriptor path, call `discoverEngine(await readEngineAssociation(projectPath))`. The association retains the project location so relative engine paths and projects inside an engine checkout resolve correctly. You can also call `discoverEngine('UEI5.7.3')` with a registered identifier or pass an absolute installation root.

`findNearestUProject(dir)` stops at the first directory containing a project and reports `ambiguous-project` when that directory contains several. A `metadata-unavailable` result retains the discovered root. `formatEngineAgent` turns discovery failures into stable `discovery/…` labels and shortens long branch names to fit the session telemetry field.

Lookup results and in-flight reads are shared for the lifetime of the Node.js process.
