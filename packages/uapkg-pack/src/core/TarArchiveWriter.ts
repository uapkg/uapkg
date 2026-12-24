import { pipeline } from 'node:stream/promises';
import { createArchiveWriteStream } from '@uapkg/common';
import { Header, Pack, ReadEntry } from 'tar';

export class TarArchiveWriter {
  async write(options: {
    archivePath: string;
    pluginRoot: string;
    rootPrefix: string;
    files: string[];
    manifest?: Buffer;
  }) {
    const archive = new Pack({
      cwd: options.pluginRoot,
      gzip: true,
      portable: true,
      noMtime: true,
      noPax: true,
      follow: true,
      preservePaths: false,
      strict: true,
      prefix: options.rootPrefix,
    });
    const done = pipeline(archive, createArchiveWriteStream(options.archivePath, 0o644));
    for (const file of options.files) {
      if (file === 'uapkg.json' && options.manifest) {
        // Stream the validated manifest at its sorted position without replacing the source file.
        const entry = new ReadEntry(
          new Header({ path: file, type: 'File', mode: 0o644, size: options.manifest.length }),
        );
        archive.add(entry);
        entry.end(options.manifest);
      } else archive.add(file);
    }
    archive.end();
    await done;
  }
}
