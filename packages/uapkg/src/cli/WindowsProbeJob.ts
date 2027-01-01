import { isBuiltin } from 'node:module';

// Check the caller's policy before starting a collector without NODE_OPTIONS or execArgv.
// Loading the experimental binding itself is confined to the private supervisor.
export function canUseWindowsProbeFFI(): boolean {
  return isBuiltin('node:ffi') && (process.permission?.has('ffi') ?? true);
}

export interface WindowsProbeJob {
  attach(pid: number): boolean;
  activeProcesses(): number | undefined;
  terminate(): boolean;
  close(): void;
}

/** The supervisor stays outside the job and owns its only, non-inheritable handle. */
export function createWindowsProbeJob(): WindowsProbeJob | 'ffi-unavailable' | 'job-failed' {
  let ffi: typeof import('node:ffi') | undefined;
  try {
    if (!canUseWindowsProbeFFI()) return 'ffi-unavailable';
    ffi = process.getBuiltinModule('node:ffi');
  } catch {
    return 'ffi-unavailable';
  }
  if (!ffi) return 'ffi-unavailable';

  try {
    const { lib, functions } = ffi.dlopen('kernel32.dll', {
      CreateJobObjectW: { return: 'pointer', arguments: ['pointer', 'pointer'] },
      OpenProcess: { return: 'pointer', arguments: ['uint32', 'int32', 'uint32'] },
      CloseHandle: { return: 'int32', arguments: ['pointer'] },
      SetInformationJobObject: { return: 'int32', arguments: ['pointer', 'int32', 'pointer', 'uint32'] },
      AssignProcessToJobObject: { return: 'int32', arguments: ['pointer', 'pointer'] },
      IsProcessInJob: { return: 'int32', arguments: ['pointer', 'pointer', 'pointer'] },
      TerminateJobObject: { return: 'int32', arguments: ['pointer', 'uint32'] },
      QueryInformationJobObject: { return: 'int32', arguments: ['pointer', 'int32', 'pointer', 'uint32', 'pointer'] },
    });
    let retained = false;
    let job: bigint | null = null;
    try {
      job = functions.CreateJobObjectW(null, null);
      if (!job) return 'job-failed';
      // JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with two LARGE_INTEGERs then LimitFlags.
      const limits = Buffer.alloc(process.arch === 'ia32' ? 112 : 144);
      limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!functions.SetInformationJobObject(job, 9, limits, limits.length)) return 'job-failed';
      const handle = job;
      // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION contains four LARGE_INTEGERs and four DWORDs.
      const accounting = Buffer.alloc(48);
      retained = true;
      return {
        attach(pid) {
          // PROCESS_SET_QUOTA, PROCESS_TERMINATE and PROCESS_QUERY_LIMITED_INFORMATION.
          const worker = functions.OpenProcess(0x0100 | 0x0001 | 0x1000, 0, pid);
          if (!worker) return false;
          try {
            const member = Buffer.alloc(4);
            return Boolean(
              functions.AssignProcessToJobObject(handle, worker) &&
              functions.IsProcessInJob(worker, handle, member) &&
              member.readInt32LE(0),
            );
          } finally {
            functions.CloseHandle(worker);
          }
        },
        activeProcesses() {
          if (functions.QueryInformationJobObject(handle, 1, accounting, accounting.length, null)) {
            return accounting.readUInt32LE(40);
          }
          return undefined;
        },
        terminate: () => Boolean(functions.TerminateJobObject(handle, 1)),
        close() {
          try {
            functions.CloseHandle(handle);
          } finally {
            lib.close();
          }
        },
      };
    } finally {
      if (!retained) {
        if (job) functions.CloseHandle(job);
        lib.close();
      }
    }
  } catch {
    return 'job-failed';
  }
}
