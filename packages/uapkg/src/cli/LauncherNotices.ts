import { writeSync } from 'node:fs';
import { z } from 'zod';
import { launcherUpdateStream } from '#cli/cli/LauncherUpdatePolicy.ts';

const noticesSchema = z
  .object({
    schemaVersion: z.literal(1),
    messages: z
      .array(
        z
          .string()
          .min(1)
          .max(2_048)
          .refine((value) => {
            for (let index = 0; index < value.length; index += 1) {
              const code = value.charCodeAt(index);
              if (code < 32 || code === 127) return false;
            }
            return true;
          }),
      )
      .max(8),
  })
  .strict();

/** Consume once so nested CLI processes cannot repeat their parent's notices. */
export function registerLauncherNoticeFooter(args: readonly string[] = process.argv.slice(2)): void {
  registerFooter('UAPKG_LAUNCHER_NOTICES', 2);
  const stream =
    process.env.UAPKG_LAUNCHER_UPDATE_NOTICES && process.env.UAPKG_OFFLINE !== '1'
      ? launcherUpdateStream(args)
      : undefined;
  if (stream) {
    registerFooter('UAPKG_LAUNCHER_UPDATE_NOTICES', stream === 'stderr' ? 2 : 1);
  } else {
    delete process.env.UAPKG_LAUNCHER_UPDATE_NOTICES;
  }
}

function registerFooter(envName: string, fd: 1 | 2): void {
  const raw = process.env[envName];
  delete process.env[envName];
  let messages: string[] = [];
  if (raw && raw.length <= 16_384) {
    try {
      const result = noticesSchema.safeParse(JSON.parse(raw));
      if (result.success) messages = [...new Set(result.data.messages)];
    } catch {
      /* Malformed inherited context must not change command behavior. */
    }
  }
  if (messages.length === 0) return;
  process.once('exit', () => {
    // Run after bootstrap reports command errors. Synchronous writes
    // also work when the argument parser exits without returning.
    try {
      writeSync(fd, `\n${messages.map((message) => `uapkg: ${message}\n`).join('')}`);
    } catch {
      /* Preserve command status and other notices when a stream is closed. */
    }
  });
}
