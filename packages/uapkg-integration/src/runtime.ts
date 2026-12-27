import { prepareIntegration } from '#integration/reconcile.ts';
import { Workspace } from '#integration/workspace.ts';
import type { IntegrationInput } from '#integration/definition.ts';

export { integrationAuthorModule } from '#integration/author.ts';
export { IntegrationDefinitionSchema, type IntegrationDefinition } from '#integration/definition.ts';

/** Finish a prior host publication before executing hooks against this workspace. */
export function recoverWorkspaceIntegration(workspaceRoot: string, installedRoots: readonly string[]): void {
  new Workspace(workspaceRoot, installedRoots);
}

/** CLI entry point: descriptor-only operations never need to initialize the C# grammar. */
export async function reconcileWorkspaceIntegration(input: IntegrationInput): Promise<{ changedFiles: string[] }> {
  const plan = prepareIntegration(input);
  return plan.commit(
    plan.needsSource ? (await import('#integration/applySourceIntegration.ts')).applySourceIntegration : undefined,
  );
}

/** Plan host edits for a caller that commits a game manifest and its descriptor in one transaction. */
export async function planWorkspaceIntegration(input: IntegrationInput, preview = false) {
  const plan = prepareIntegration(input, preview);
  return plan.changes(
    plan.needsSource ? (await import('#integration/applySourceIntegration.ts')).applySourceIntegration : undefined,
  );
}
