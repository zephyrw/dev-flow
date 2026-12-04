import type {
  AgyAccount,
  AgyQuotaSnapshot,
  AgyRealm,
  AgyAccountSettings,
  AgyUsagePermit,
  AgyAccountOperation,
  AgyDomainWait,
  AgyAccountAudit,
  QuotaWindow,
  AgyQuotaTrigger,
  AgyAccountAuth,
} from "../../contracts/src/agy-account.js";

export interface ActiveCredentialInspection {
  exists: boolean;
  username?: string;
  secret_fingerprint?: string;
  last_modified?: string;
  account_id?: string;
  secret_ref?: string;
  matches_expected_ref?: boolean;
  auth?: Partial<AgyAccountAuth>;
}

export interface AuthHostCapabilities {
  supported: boolean;
  platform: string;
  dpapi_available: boolean;
  cred_manager_available: boolean;
  named_mutex_available: boolean;
  encrypted_storage_available?: boolean;
  credential_store_available?: boolean;
  domain_lock_available?: boolean;
  version: string;
}

export interface AuthHostPort {
  isDomainLockHeld(realmId: string): boolean;
  compareActive(realmId: string, secretRef: string): Promise<boolean>;
  capabilities(): Promise<AuthHostCapabilities>;
  inspectActive(realmId: string, expectedSecretRef?: string): Promise<ActiveCredentialInspection>;
  captureActive(
    realmId: string,
    accountId: string,
  ): Promise<{
    secret_ref: string;
    credential_revision: number;
    auth?: Partial<AgyAccountAuth>;
  }>;
  activateSaved(
    realmId: string,
    accountId: string,
    secretRef: string,
    expectedActiveRef?: string,
  ): Promise<{ credential_revision: number }>;
  restoreBackup(realmId: string, backupRef: string, expectedActiveRef?: string): Promise<void>;
  clearActiveForLogin(realmId: string, expectedActiveRef?: string): Promise<{ backupRef?: string }>;
  deleteSaved(realmId: string, secretRef: string): Promise<void>;
  acquireDomainLock(
    realmId: string,
  ): Promise<{ acquired: boolean; release: () => Promise<void> }>;
}

export interface AccountProbeResult {
  email?: string;
  plan_tier?: string;
  cli_version: string;
  windows: QuotaWindow[];
  raw_output: string;
  pools: Array<{
    pool_id: string;
    model_ids: string[];
    windows: QuotaWindow[];
    capability_verified?: boolean;
  }>;
  executable_fingerprint: string;
  capability_verified: boolean;
  timings?: { prepare_ms: number; cli_ms: number; parse_ms: number };
}

export interface AccountProbeOptions {
  force?: boolean;
  cwd?: string;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  onProgress?: (phase: "started" | "exited" | "result") => void;
  signal?: AbortSignal;
  account_id?: string;
  credential_revision?: number;
  model_id?: string;
}

export interface ModelProbeLifecycle {
  binding: { realm_id: string; account_id: string; auth_epoch: number; permit_id: string };
  started(pid?: number): void;
  stopped(): void;
}

export interface AccountIdentityResult {
  email: string;
  subject?: string;
  cli_version: string;
  raw_output: string;
}

export interface AccountProbePort {
  getExecutableFingerprint?(): Promise<string | undefined>;
  probeModels?(options?: AccountProbeOptions): Promise<NonNullable<import("../../contracts/src/agy-account.js").AgyAccount["models"]>>;
  probeIdentity(options?: AccountProbeOptions): Promise<AccountIdentityResult>;
  probeUsage(options?: AccountProbeOptions): Promise<AccountProbeResult>;
  probeModelAccess(
    modelId: string,
    options?: AccountProbeOptions,
  ): Promise<boolean>;
}

export interface OwnedLoginJobPort {
  startLoginJob(options: {
    realmId: string;
    operationId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    jobId: string;
    waitForCompletion: () => Promise<{ success: boolean; error?: string }>;
    cancel: () => Promise<void>;
  }>;
}

export interface ManagedProcessInfo {
  pid: number;
  permit_id?: string;
  account_id?: string;
  auth_epoch?: number;
}

export interface ExternalProcessInfo {
  pid: number;
  exe_path: string;
  sid?: string;
  create_time?: number;
}

export function isExternalAgyDesktopProcess(process: ExternalProcessInfo): boolean {
  return /(?:^|[\\/])antigravity(?: ide)?(?:\.exe)?$/i.test(process.exe_path);
}

// A switch changes the selected account for future work. An open client
// alone says nothing about whether the active identity changed concurrently.
export async function externalProcessBlocksRestore(host: ProcessHostPort, kind: AgyAccountOperation["kind"]) {
  if (kind === "switch") return false;
  const external = await host.findExternalAgyProcesses();
  return external.some(isExternalAgyDesktopProcess) ||
    (["probe", "maintenance", "reauth"].includes(kind) && external.length > 0);
}

export interface ProcessHostPort {
  listManagedProcesses(realmId: string): Promise<ManagedProcessInfo[]>;
  findExternalAgyProcesses(): Promise<ExternalProcessInfo[]>;
  stopProcess(pid: number, reason: string): Promise<boolean>;
  confirmProcessesStopped(pids: number[], timeoutMs: number): Promise<boolean>;
  confirmPermitStopped?(permit: import("../../contracts/src/agy-account.js").AgyUsagePermit): Promise<boolean>;
}

export interface ConsumerOccupancy {
  consumer_id: string;
  permit_ids: string[];
  required_pool_ids: string[];
  required_model_ids?: string[];
  allowed_account_ids: string[] | null;
  can_pause: boolean;
  opaque_recovery_ref?: unknown;
}

export interface AccountCommittedEvent {
  realm_id: string;
  operation_id: string;
  account_id: string;
  auth_epoch: number;
  saved_ref?: unknown;
  outcome?: "switched" | "restored";
  original_operation_id?: string;
  workflow_id?: string;
  model_selection_required?: boolean;
}

export interface AccountConsumerPort {
  isWaitCurrent?(ref: { original_operation_id: string; source_run_id?: string }): boolean;
  allowsAutoSwitch?(): Promise<boolean>;
  onQuotaExhausted?(trigger: AgyQuotaTrigger): Promise<void>;
  listOccupancy(): Promise<ConsumerOccupancy[]>;
  prepareSwitch(operationId: string, options?: { preserveRunning: boolean }): Promise<{ savedRef: unknown }>;
  quiesce(operationId: string): Promise<void>;
  confirmStopped(operationId: string): Promise<boolean>;
  onAccountCommitted(event: AccountCommittedEvent): Promise<void>;
}

export interface ClockPort {
  now(): number;
  toISOString(): string;
}

export interface AuditPort {
  record(entry: {
    realm_id: string;
    account_id?: string;
    operation_id?: string;
    action: string;
    details?: Record<string, unknown>;
  }): void;
}
