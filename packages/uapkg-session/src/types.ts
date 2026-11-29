import type { ClientInvocation } from '@uapkg/client';

export type PackageEvent =
  | { type: 'package.download'; registryId: string; package: string; version: string }
  | {
      type: 'package.install';
      registryId: string;
      package: string;
      version: string;
      dependencyType: 'direct' | 'transitive';
      cacheHit: boolean;
      engineVersion?: string;
    };

export type TimingName = 'cli.startup' | 'dependencies.resolve';
export type EventData =
  | PackageEvent
  | { type: 'session_size_reached'; eventCount: number; eventBytes: number }
  | { type: 'timing'; name: TimingName; durationMs: number }
  | {
      type: 'command.completed';
      outcome: 'success' | 'failure';
      exitCode: number;
      durationMs: number;
      diagnosticCode?: string;
    }
  | { type: 'crash'; name: string; message: string; stack?: string; truncated?: boolean };
export type SessionEvent = EventData & { eventId: string; offsetMs: number };
export interface SessionHeader extends ClientInvocation {
  schemaVersion: 1;
  startedAt: string;
}
export interface SessionBatch extends SessionHeader {
  events: SessionEvent[];
}
