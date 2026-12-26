import type { Dirent } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PLUGIN_MOUNT_MARKER,
  PluginManifestSchema,
  pluginMountName,
  unrealBuildArtifact,
} from '@uapkg/package-manifest-schema';
import { hashPluginFile } from '#installer/core/ManagedPluginTree.ts';

export interface PluginMountInputs {
  /** Paths relative to the checkout, using the same spelling under the mount. */
  links: string[];
  files: Record<string, string>;
  directories: string[];
}

const generated = /^(?:Intermediate|Saved|DerivedDataCache)$/i;
const binaryTree = /^Binaries$/i;
const hidden = /^(?:\.|node_modules$)/i;
const descriptor = /\.uplugin$/i;
const live = /^(?:Source|Content|Config|Resources|Shaders|Localization|ThirdParty)$/i;

function child(prefix: string, name: string) {
  return prefix ? prefix + '/' + name : name;
}

function ordinary(entry: Dirent, path: string) {
  if (!pluginMountName(entry.name)) throw new Error('Unsafe plugin mount input name: ' + path);
  if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()))
    throw new Error('Expected a regular file or directory in the plugin checkout: ' + path);
}

/** Enumerate one level without following aliases or entering generated output trees. */
async function children(source: string, prefix: string) {
  const directory = join(source, prefix);
  if (!(await lstat(directory)).isDirectory()) throw new Error('Expected a physical plugin directory: ' + directory);
  const entries = await readdir(directory, { withFileTypes: true });
  const names = new Set<string>();
  for (const { name } of entries) {
    const key = name.toLowerCase();
    if (names.has(key)) throw new Error('Ambiguous case in plugin mount: ' + child(prefix, name));
    names.add(key);
  }
  return entries;
}

/** Arbitrary custom directories may contain an entire plugin or a second build tree. */
async function checkCustomDirectory(source: string, prefix: string) {
  for (const entry of await children(source, prefix)) {
    const path = child(prefix, entry.name);
    if (entry.isSymbolicLink())
      throw new Error('Cannot link a plugin directory containing a filesystem alias: ' + path);
    if (/\.(?:uplugin|uproject)$/i.test(entry.name) || binaryTree.test(entry.name) || generated.test(entry.name))
      throw new Error('Cannot share a nested Unreal plugin or build directory: ' + path + '. Use a separate checkout.');
    if (entry.isDirectory()) await checkCustomDirectory(source, path);
  }
}

/** Reject a precompiled module only when its descriptor and an actual UE library agree. */
async function checkBinaryOnly(source: string, directory: string, filename: string) {
  const text = await readFile(join(source, filename), 'utf8');
  let plugin: unknown;
  try {
    plugin = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // Descriptor syntax remains Unreal's responsibility.
    return;
  }
  if (!plugin || typeof plugin !== 'object' || !('Modules' in plugin) || !Array.isArray(plugin.Modules)) return;
  const modules = new Set(plugin.Modules.map((item) => typeof item?.Name === 'string' && item.Name.toLowerCase()));
  if (!modules.size) return;
  for (const platform of await children(source, directory)) {
    if (!platform.isDirectory() || hidden.test(platform.name) || /^ThirdParty$/i.test(platform.name)) continue;
    const folder = child(directory, platform.name);
    for (const file of await children(source, folder)) {
      const match =
        /^(?:lib)?(?:Unreal|UE[45])(?:Editor|Game|Client|Server)-([^. -]+)(?:-.*)?\.(?:dll|so|dylib)$/i.exec(file.name);
      if (file.isFile() && match && modules.has(match[1]!.toLowerCase())) {
        throw new Error(
          'Cannot mount a precompiled-only Unreal plugin: ' + child(folder, file.name) + '. Use a source checkout.',
        );
      }
    }
  }
}

/** Plan an isolated local mount without writing to the checkout or hashing live source and content trees. */
export async function pluginMountInputs(source: string): Promise<PluginMountInputs> {
  const root = await children(source, '');
  if (root.some((entry) => entry.name.toLowerCase() === PLUGIN_MOUNT_MARKER))
    throw new Error('Cannot mount another managed plugin directory. Refer to the original checkout: ' + source);
  const descriptors = root.filter((entry) => descriptor.test(entry.name));
  if (descriptors.length !== 1 || !descriptors[0]!.isFile() || hidden.test(descriptors[0]!.name))
    throw new Error('Expected one regular .uplugin descriptor in ' + source);
  const pluginName = descriptors[0]!.name.slice(0, -'.uplugin'.length);
  const config = root.find((entry) => entry.name.toLowerCase() === 'uapkg.json');
  if (config && !config.isFile()) throw new Error('Expected a regular uapkg.json in ' + source);
  const manifest = config && PluginManifestSchema.parse(JSON.parse(await readFile(join(source, config.name), 'utf8')));
  const inputs = new Set(manifest?.mount?.inputs);
  const links: string[] = [];
  const files: Record<string, string> = Object.create(null);
  const directories = new Set<string>();

  async function copy(path: string) {
    const file = join(source, path);
    if (!(await lstat(file)).isFile()) throw new Error('Expected a regular plugin input: ' + file);
    files[path] = await hashPluginFile(file);
  }

  // Descend through physical parents, including only named SDK inputs and Binaries/ThirdParty.
  async function binaries(path: string, include: boolean, top: boolean) {
    for (const entry of await children(source, path)) {
      if (hidden.test(entry.name)) continue;
      const key = child(path, entry.name);
      const selected = inputs.delete(key) || include || (top && /^ThirdParty$/i.test(entry.name));
      if (!selected && ![...inputs].some((input) => input.startsWith(key + '/'))) continue;
      ordinary(entry, key);
      if (unrealBuildArtifact(entry.name) || generated.test(entry.name) || /\.(?:uplugin|uproject)$/i.test(entry.name))
        throw new Error('Cannot mount an Unreal build artifact or nested plugin as an SDK input: ' + key);
      directories.add(path);
      if (entry.isDirectory()) {
        directories.add(key);
        await binaries(key, selected, false);
      } else if (selected) await copy(key);
    }
  }

  async function collect(prefix: string, entries: Dirent[]) {
    for (const entry of entries) {
      const name = entry.name;
      if (
        hidden.test(name) ||
        generated.test(name) ||
        (entry.isFile() && !descriptor.test(name) && unrealBuildArtifact(name))
      )
        continue;
      const path = child(prefix, name);
      ordinary(entry, path);
      if (binaryTree.test(name)) {
        await binaries(path, false, true);
      } else if (entry.isFile()) {
        if (
          prefix &&
          descriptor.test(name) &&
          name.toLowerCase() !== (pluginName + '_' + prefix.split('/')[1] + '.uplugin').toLowerCase()
        )
          throw new Error('Unexpected nested plugin descriptor: ' + path);
        await copy(path);
      } else if (!prefix && /^Platforms$/i.test(name)) {
        // Keep extension roots physical so platform builds cannot write to the checkout.
        directories.add(path);
        for (const platform of await children(source, path)) {
          if (
            hidden.test(platform.name) ||
            generated.test(platform.name) ||
            binaryTree.test(platform.name) ||
            unrealBuildArtifact(platform.name)
          )
            continue;
          const key = child(path, platform.name);
          ordinary(platform, key);
          if (/\.(?:uplugin|uproject)$/i.test(platform.name))
            throw new Error('Unexpected nested plugin or project: ' + key);
          if (platform.isDirectory()) {
            directories.add(key);
            await collect(key, await children(source, key));
          } else await copy(key);
        }
      } else {
        if (!live.test(name)) await checkCustomDirectory(source, path);
        links.push(path);
      }
    }
  }
  await collect('', root);
  if (inputs.size) throw new Error('Missing declared plugin mount inputs in ' + source + ': ' + [...inputs].join(', '));
  const outputs = root.find((item) => binaryTree.test(item.name));
  if (outputs && !links.some((key) => /(?:^|\/)Source$/i.test(key)))
    await checkBinaryOnly(source, outputs.name, descriptors[0]!.name);
  return { links: links.sort(), files, directories: [...directories].sort() };
}
