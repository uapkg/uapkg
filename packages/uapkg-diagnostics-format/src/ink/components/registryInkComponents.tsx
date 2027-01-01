import type {
  CacheReadErrorDiagnostic,
  GitErrorDiagnostic,
  NetworkErrorDiagnostic,
  RegistryNotFoundDiagnostic,
  RegistryUnreachableDiagnostic,
  SchemaInvalidDiagnostic,
} from '@uapkg/diagnostics';
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import type { DiagnosticBodyProps, DiagnosticInkComponentMap } from '#diagnostics-format/ink/contracts/InkTypes.ts';

function NetworkError({ diagnostic }: DiagnosticBodyProps): ReactElement {
  const data = (diagnostic as NetworkErrorDiagnostic).data;
  return (
    <Box flexDirection="column">
      <Text>
        URL: <Text color="gray">{data.url}</Text>
      </Text>
      <Text color="gray">{data.reason}</Text>
    </Box>
  );
}

function GitError({ diagnostic }: DiagnosticBodyProps): ReactElement {
  const data = (diagnostic as GitErrorDiagnostic).data;
  return (
    <Box flexDirection="column">
      <Text>
        Command: <Text color="gray">{data.command}</Text>
      </Text>
      {data.exitCode !== undefined ? (
        <Text>
          Exit: <Text color="yellow">{data.exitCode}</Text>
        </Text>
      ) : null}
      {data.stderr ? <Text color="gray">{data.stderr}</Text> : null}
    </Box>
  );
}

function SchemaInvalid({ diagnostic }: DiagnosticBodyProps): ReactElement {
  const data = (diagnostic as SchemaInvalidDiagnostic).data;
  return (
    <Box flexDirection="column">
      <Text>
        File: <Text color="cyan">{data.filePath}</Text>
      </Text>
      {data.issues.map((issue) => (
        <Text key={issue}> • {issue}</Text>
      ))}
    </Box>
  );
}

function RegistryNotFound({ diagnostic }: DiagnosticBodyProps): ReactElement {
  const data = (diagnostic as RegistryNotFoundDiagnostic).data;
  return (
    <Text>
      Registry <Text color="cyan">{data.registryName}</Text> is not defined in configuration.
    </Text>
  );
}

function CacheReadError({ diagnostic }: DiagnosticBodyProps): ReactElement {
  const data = (diagnostic as CacheReadErrorDiagnostic).data;
  return (
    <Box flexDirection="column">
      <Text>
        Cache: <Text color="cyan">{data.cachePath}</Text>
      </Text>
      <Text color="gray">{data.reason}</Text>
    </Box>
  );
}

function RegistryUnreachable({ diagnostic }: DiagnosticBodyProps): ReactElement {
  const data = (diagnostic as RegistryUnreachableDiagnostic).data;
  return (
    <Box flexDirection="column">
      <Text>
        Registry: <Text color="cyan">{data.registryName}</Text>
      </Text>
      <Text>
        URL: <Text color="cyan">{data.url}</Text>
      </Text>
      {data.gitExitCode !== undefined ? (
        <Text>
          Git exit code: <Text color="yellow">{data.gitExitCode}</Text>
        </Text>
      ) : null}
      {data.httpStatus !== undefined ? (
        <Text>
          HTTP status: <Text color="yellow">{data.httpStatus}</Text>
        </Text>
      ) : null}
      <Text color="gray">{data.cause}</Text>
      <Text color="gray">Cache state: {data.initialized ? 'initialized' : 'not initialized'}</Text>
    </Box>
  );
}

export const registryInkComponents: DiagnosticInkComponentMap = {
  NETWORK_ERROR: NetworkError,
  GIT_ERROR: GitError,
  SCHEMA_INVALID: SchemaInvalid,
  REGISTRY_NOT_FOUND: RegistryNotFound,
  CACHE_READ_ERROR: CacheReadError,
  REGISTRY_UNREACHABLE: RegistryUnreachable,
};
