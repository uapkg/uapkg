// ---------------------------------------------------------------------------
// @uapkg/installer — public API
// ---------------------------------------------------------------------------

// Contracts
export type {
  InstallAction,
  InstallActionType,
  InstallerOptions,
  InstallPlan,
  InstallPackageObservation,
  InstallReport,
  InstallSummary,
  PackageInstallOutcome,
  PackageInstallStatus,
  VerifiedRelease,
} from '#installer/contracts/InstallerTypes.ts';
export type {
  BuiltInSafetyPolicyId,
  SafetyContext,
  SafetyEvaluation,
  SafetyPolicy,
} from '#installer/contracts/SafetyPolicyTypes.ts';
export type {
  DownloadStatusSnapshot,
  InstallTotals,
  SlotSnapshot,
  SlotState,
} from '#installer/contracts/StatusStreamTypes.ts';

// Core
export { PluginMountRecoveryConflict } from '#installer/core/IsolatedPlugin.ts';
export { assertInstallationSettled, recoverInstallTransactions } from '#installer/core/InstallTransaction.ts';
export { type ClaimsVerificationInput, ClaimsVerifier } from '#installer/core/ClaimsVerifier.ts';
export { type DiskStateEntry, DiskStateInspector } from '#installer/core/DiskStateInspector.ts';
export { Installer, type InstallerConstructorOptions } from '#installer/core/Installer.ts';
export { InstallPlanner } from '#installer/core/InstallPlanner.ts';
export { LocalPluginLinks, preservedPluginName, type PluginSwitchEffect } from '#installer/core/LocalPluginLinks.ts';
export { PluginLinkDuplicateError } from '#installer/core/PluginLinkVisibility.ts';
export { describeSwitchEffects, switchRequiresForce } from '#installer/core/PluginSwitchPreview.ts';
export { observePluginLink, type ObservedPluginLink } from '#installer/core/ObservedPluginLink.ts';
export { checkoutDescriptor, lockedPlugin, pluginInstallPath } from '#installer/core/LocalPluginCheckout.ts';
export { protectLocalSources } from '#installer/core/LocalSources.ts';
export { packageFiles } from '#installer/core/ManagedPluginTree.ts';
export { recoverShardTransactions } from '#installer/shards/ShardTransaction.ts';
export { recoverPluginTransactions } from '#installer/core/PluginTransaction.ts';
export { installedWithPatch, patchRemovalInstallPath } from '#installer/core/VerifiedReleaseStore.ts';
export { IntegrityVerifier } from '#installer/core/IntegrityVerifier.ts';
export {
  type DownloadOptions,
  type DownloadProgress,
  type DownloadResult,
  PackageDownloader,
  DownloadFailure,
} from '#installer/core/PackageDownloader.ts';
export { PackageExtractor } from '#installer/core/PackageExtractor.ts';
export { PackageRemover } from '#installer/core/PackageRemover.ts';
export { applyPluginPatch } from '#installer/patch/ApplyPluginPatch.ts';
export { resolvePatchFilters } from '#installer/patch/PatchPathFilters.ts';
export {
  capturePluginPatch,
  describeGeneratedFiles,
  type PatchSelection,
  type PluginPatchChange,
} from '#installer/patch/CapturePluginPatch.ts';

export { withShardUpstream } from '#installer/shards/InstallShards.ts';
export { syncShards, PluginMountSyncError } from '#installer/shards/SyncShards.ts';
export { shardLocations, type ShardLocation } from '#installer/shards/ShardLocation.ts';
export { readShardRuntimeMap, type ShardRuntimeInfo } from '#installer/shards/ShardRuntimeMap.ts';
export { recordShardPatch, verifyShardOwnership } from '#installer/shards/ShardStore.ts';
export { removeShardPatch } from '#installer/shards/RemoveShardPatch.ts';
export { assertVendorComplete } from '#installer/vendor/VendorJournal.ts';
export {
  hasVendorState,
  planVendorInstall,
  vendorSnapshot,
  removeVendorInventory,
  assertVendorPatchReady,
  recoverVendor,
  vendorPatchEdit,
  vendorRuntimePin,
} from '#installer/vendor/VendorSnapshot.ts';

// Safety
export { NoMarkerPolicy } from '#installer/safety/NoMarkerPolicy.ts';
export { SafetyPolicyRegistry, type SafetyVerdict } from '#installer/safety/SafetyPolicyRegistry.ts';

// Status
export { SlotTable } from '#installer/status/SlotTable.ts';
export { StatusStream } from '#installer/status/StatusStream.ts';
