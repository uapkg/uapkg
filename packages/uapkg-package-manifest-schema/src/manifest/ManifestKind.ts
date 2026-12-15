import { z } from 'zod';

/**
 * Manifest kind determines schema-level constraints.
 *
 * - `project`  — root project manifest (may have overrides)
 * - `plugin`   — plugin manifest (must NOT have overrides)
 * - `shard`    — private C++ sources compiled into each consuming module
 */
export const ManifestKindSchema = z.enum(['project', 'plugin', 'shard']);

export type ManifestKind = z.infer<typeof ManifestKindSchema>;
