/** Importing the client must not load the native addon or inspect the user's OS. */
export async function readRawMachineId(): Promise<string | undefined> {
  try {
    const { getMachineId } = await import('@mongodb-js/native-machine-id');
    return await getMachineId({ raw: true });
  } catch {
    // The OS or native addon may be unavailable in this environment.
    return undefined;
  }
}
