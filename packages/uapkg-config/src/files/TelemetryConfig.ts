import { statSync } from 'node:fs';
import type { ConfigLayer, ConfigValueWithOrigin } from '#config/contracts/ConfigTypes.ts';
import { ConfigLayerBuilder } from '#config/core/ConfigLayerBuilder.ts';

export function telemetrySetting(layers: readonly ConfigLayer[]): ConfigValueWithOrigin & { value: boolean } {
  if (process.env.UAPKG_NO_TELEMETRY === '1') return { source: 'environment', value: false };
  let setting: ConfigValueWithOrigin & { value: boolean } = { source: 'default', value: true };
  for (const { source, file, values, ignoredReason } of layers) {
    const raw = values.telemetry;
    // Unreadable files and malformed choices must never implicitly grant permission.
    if (ignoredReason || (raw !== undefined && typeof raw !== 'boolean')) return { source, file, value: false };
    if (raw === undefined) continue;
    setting = { source, file, value: raw };
    if (source === 'global' && !raw) break;
  }
  return setting;
}

/** Resolve against the originating invocation's directory, including on a later retry. */
export function isTelemetryEnabled(cwd = process.cwd()): boolean {
  if (process.env.UAPKG_NO_TELEMETRY === '1') return false;
  try {
    if (!statSync(cwd).isDirectory()) return false;
    return telemetrySetting(new ConfigLayerBuilder().build(cwd).layers).value;
  } catch {
    return false;
  }
}
