import { hasAccountIdentityMismatch, isQuotaPoolVerified, quotaPoolCoversModel, isArgonModel, isArgonQuotaPool, ARGON_QUOTA_POOL, getObservedFiveHourResetAt, resolveEffectiveAccountState } from "./quota.js";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import {
  AgyAccountSettingsSchema,
  AgyAccountSettingsPatchSchema,
  AgyAccountUiPreferencesSchema,
  AgyAccountUiPreferencesPatchSchema,
  AgyAccountPolicyPatchSchema,
  AgyAccountOperationSchema,
  AgyUsagePermitSchema,
  AgyAccountPolicySchema,
  AgyAccountDtoSchema,
  AgyModelCategorySchema,
  type AgyModelCategory,
} from "../../contracts/src/agy-account.js";
import { getAgyModelCategory } from "../../adapters/agy/src/model-configuration.js";
import type {
  AgyRealm,
  AgyUsagePermit,
  AgyAccountOperation,
  AgyAccountSettings,
  AgyAccountSettingsPatch,
  AgyAccountUiPreferences,
  AgyAccountUiPreferencesPatch,
  AgyAccount,
  AgyQuotaSnapshot,
  AgyPendingDemand,
  AgyManagementSelectionContext,
  AgyQuotaTrigger,
  WindowKind,
} from "../../contracts/src/agy-account.js";
import { AGY_MODEL_POOL_IDS } from "./quota-ranking.js";
import type { AgyAccountRepository } from "./repository.js";
import type {
  AuthHostPort,
  AccountProbePort,
  AccountProbeResult,
  ProcessHostPort,
  AccountConsumerPort,
  ClockPort,
  AuditPort,
  ModelProbeLifecycle,
} from "./ports.js";
import {
  SwitchOperationExecutor,
  type SwitchResult,
} from "./switch-operation.js";
import { AgyReconciler } from "./reconcile.js";
import { AgyEnrollmentService } from "./enrollment.js";
import { AgyManualSwitchService } from "./manual-switch.js";
import { AgyMaintenanceService } from "./maintenance.js";
import { selectCandidates, evaluateAccountForDemand, isAccountModelsFresh } from "./selector.js";
import { computeDomainWait } from "./wait-policy.js";
import { AgyDomainCoordinator } from "./coordinator.js";
import { AgyLoginLauncher } from "./login.js";
import { credentialCapabilitiesReady } from "./credential-capabilities.js";
import { isExternalAgyDesktopProcess } from "./ports.js";

export class AccountServiceError extends Error {
  constructor(
    public code: string,
    public statusCode = 409,
    message?: string,
  ) {
    super(message || code);
  }
}

/** Admission stopped before issuing a permit; carries identity, never credentials. */
export class AccountQuotaAdmissionError extends AccountServiceError {
  constructor(
    public realm_id: string,
    public account_id: string,
    public auth_epoch: number,
    public operation_id?: string,
  ) {
    super(operation_id ? "account_switch_pending" : "active_account_quota_exhausted");
  }
}

function isOnlyQuotaExhaustion(evaluation: ReturnType<typeof evaluateAccountForDemand>) {
  return evaluation.excluded_reasons.length > 0 && evaluation.excluded_reasons.every(reason =>
    ["quota_exhausted_not_reset", "five_hour_exhausted_unknown_reset", "weekly_exhausted_unknown_reset"].includes(reason));
}

export interface ServiceControlRequest {
  realmId: string;
  requestId: string;
  expectedRevision?: number;
  expectedControlGeneration?: number;
}

export interface OperationReceipt {
  operation_id: string;
  revision: number;
  phase: string;
  error?: string;
}

type QuotaRefreshFailure = { account_id: string; error?: string };
const QUOTA_QUERY_TIMEOUT_MS = 120_000;
const QUOTA_STARTUP_TIMEOUT_MS = 30_000;
const QUOTA_REFRESH_TIMEOUT_MS = 180_000;
const QUOTA_REFRESH_BACKOFF_MS = [1_000, 3_000];
const RETRYABLE_QUOTA_REFRESH_ERRORS = new Set([
  "probe_startup_timeout", "probe_timeout", "network_error", "agy_usage_prepare_timeout",
  "probe_identity_busy", "quota_response_unverified",
]);
const QUOTA_AUTH_FAILURE = /^(?:authentication_required|invalid_grant|unauthenticated|auth_invalid|login_required|HTTP_401)$/i;

type QuotaRefreshState = {
  id: string;
  status: "running" | "succeeded" | "partial" | "failed" | "cancelled";
  phase?: "queued" | "starting" | "querying" | "retrying";
  account_id?: string;
  auth_epoch?: number;
  pending_account_ids?: string[];
  scope?: "active_only" | "all";
  started_at: string;
  finished_at?: string;
  unreturned_pool_ids?: string[];
  error?: string;
  refresh_errors?: QuotaRefreshFailure[];
};
type QuotaRefreshAttempt = {
  attempt: number;
  started_at: string;
  process_started_at?: string;
  process_exited_at?: string;
  result_received_at?: string;
  finished_at?: string;
  outcome?: "succeeded" | "partial" | "failed" | "preempted" | "cancelled";
  reason?: string;
};
type QuotaRefreshResult = ReturnType<AgyAccountService["getPresentation"]> & {
  refresh_scope: "active_only"; refresh_errors: QuotaRefreshFailure[]; unreturned_pool_ids?: string[];
};

export interface AgyUsageRequest {
  force_model_probe?: boolean;
  realm_id: string;
  consumer_id: string;
  usage_kind: "execution" | "probe" | "login";
  required_pool_ids: string[];
  required_model_ids?: string[];
  model_id?: string;
  allowed_account_ids?: string[] | null;
  policy_revision?: number;
}

export function inferPermitCategory(permit: AgyUsagePermit): AgyModelCategory | "unknown" {
  if (permit.model_category) return permit.model_category;
  if (permit.model_id) return getAgyModelCategory(permit.model_id);
  if (permit.required_pool_ids && permit.required_pool_ids.length > 0) {
    const hasGemini = permit.required_pool_ids.some((p) => p.toLowerCase().includes("gemini"));
    const hasClaude = permit.required_pool_ids.some((p) => p.toLowerCase().includes("claude") || p.toLowerCase().includes("gpt"));
    if (hasGemini && !hasClaude) return "gemini";
    if (hasClaude && !hasGemini) return "other";
  }
  return "unknown";
}

export interface UsagePermit {
  permit_id: string;
  realm_id: string;
  account_id: string;
  auth_epoch: number;
  realm_revision: number;
}

export interface UsageOutcome {
  permit_id: string;
  success: boolean;
  reason?: string;
}

export interface AccountOperationRequest {
  realm_id: string;
  request_id: string;
  kind: AgyAccountOperation["kind"];
  selection?: { mode: "auto" } | { mode: "explicit"; account_id: string };
  model_id?: string;
  expected_epoch?: number;
  required_pool_ids?: string[];
  expected_revision?: number;
  expected_settings_revision?: number;
  expected_account_revision?: number;
  account_id?: string;
  alias?: string;
  mode?: "login" | "capture_current";
  reauth_disposition?: AgyAccountOperation["reauth_disposition"];
  expected_identity?: string;
  selected_account_ids?: string[];
  operation_id?: string;
  workflow_id?: string;
  source_run_id?: string;
  original_operation_id?: string;
}

export interface WorkflowAccountOperationRequest
  extends AccountOperationRequest {
  consumer_id?: string;
  kind: "switch";
  trigger: "workflow_quota" | "workflow_auth";
  source_event_key: string;
  allowed_account_ids?: string[] | null;
  night_pool?: "normal" | "strict";
  required_model_ids?: string[];
  quota_trigger?: AgyQuotaTrigger;
  quota_window?: WindowKind | "unknown";
}

export interface WorkflowWaitReference {
  original_operation_id: string;
  consumer_id?: string;
  workflow_id?: string;
  source_run_id?: string;
}

export class DefaultClockPort implements ClockPort {
  now(): number {
    return Date.now();
  }
  toISOString(): string {
    return new Date().toISOString();
  }
}

export class AgyAccountService {
  private consumers: AccountConsumerPort[] = [];
  private switchExecutor: SwitchOperationExecutor;
  private reconciler: AgyReconciler;
  private enrollmentService: AgyEnrollmentService;
  private manualSwitchService: AgyManualSwitchService;
  private maintenanceService: AgyMaintenanceService;
  private isTicking = false;
  private closing = false;
  private domainLockRelease?: () => Promise<void>;
  // Keep responsibility after lease loss until owned jobs have actually stopped.
  private ownedRealms = new Set<string>();
  private coordinator = new AgyDomainCoordinator();
  private consumerIds = new Map<AccountConsumerPort, string>();
  private activeAbort?: AbortController;
  private capabilitySnapshot?: any;
  private automationRealms = new Set<string>();
  private workflowWaitValidator?: (ref: WorkflowWaitReference) => boolean;
  private workflowWaitDiscarded?: (ref: WorkflowWaitReference) => void;
  private lastActiveQuotaProbe = new Map<string, number>();
  private cachedExecutableFingerprint?: string;

  private async resolveExecutableFingerprint(): Promise<string | undefined> {
    try {
      const fp = await this.probe.getExecutableFingerprint?.();
      if (fp) this.cachedExecutableFingerprint = fp;
      return fp ?? this.cachedExecutableFingerprint;
    } catch {
      return this.cachedExecutableFingerprint;
    }
  }

  setWorkflowWaitValidator(
    validator: ((ref: WorkflowWaitReference) => boolean) | undefined,
    onDiscard?: (ref: WorkflowWaitReference) => void,
  ): void {
    this.workflowWaitValidator = validator;
    this.workflowWaitDiscarded = onDiscard;
  }

  constructor(
    private repository: AgyAccountRepository,
    private authHost: AuthHostPort,
    private probe: AccountProbePort,
    private processHost: ProcessHostPort,
    private clock: ClockPort = new DefaultClockPort(),
    private audit?: AuditPort,
    loginLauncher?: AgyLoginLauncher,
    capabilitySnapshot?: any,
  ) {
    this.capabilitySnapshot = capabilitySnapshot;
    this.switchExecutor = new SwitchOperationExecutor(
      this.repository,
      this.authHost,
      this.probe,
      this.processHost,
      this.consumers,
      this.clock,
      this.consumerIds,
    );
    this.reconciler = new AgyReconciler(
      this.repository,
      this.authHost,
      this.probe,
      this.processHost,
    );
    this.enrollmentService = new AgyEnrollmentService(
      this.repository,
      this.authHost,
      this.probe,
      loginLauncher,
    );
    this.manualSwitchService = new AgyManualSwitchService(
      this.repository,
      this.switchExecutor,
      this.clock,
    );
    this.maintenanceService = new AgyMaintenanceService(
      this.repository,
      this.authHost,
      this.probe,
      this.clock,
    );
  }

  // 消费者注册
  registerConsumer(
    consumer: AccountConsumerPort,
    consumerId = "workflow",
  ): () => void {
    if ([...this.consumerIds.values()].includes(consumerId))
      throw new AccountServiceError("consumer_already_registered");
    this.consumerIds.set(consumer, consumerId);
    this.consumers.push(consumer);
    return () => {
      const idx = this.consumers.indexOf(consumer);
      if (idx >= 0) this.consumers.splice(idx, 1);
      this.consumerIds.delete(consumer);
    };
  }

  initializeSettings(
    realmId: string,
    defaults: Partial<AgyAccountSettings> & { enabled?: boolean } = {},
  ): AgyAccountSettings {
    const existing = this.repository.getSettings(realmId);
    if (existing) return existing;
    const settings = AgyAccountSettingsSchema.parse({
      ...defaults,
      realm_id: realmId,
      revision: 1,
      updated_at: this.clock.toISOString(),
    });
    this.repository.saveSettings(settings);
    if (!this.repository.getRealm(realmId) && defaults.enabled)
      this.repository.saveRealm({
        realm_id: realmId,
        owner: "devflow",
        active_account_id: null,
        auth_epoch: 0,
        phase: "idle",
        revision: 1,
        service_state: "stopped",
        desired_enabled: false,
        control_generation: 0,
      });
    return settings;
  }

  isManaged(realmId = "default-agy-realm"): boolean {
    const realm = this.repository.getRealm(realmId);
    return (
      !!realm && (realm.desired_enabled || realm.service_state === "stopping")
    );
  }

  resolveModelPools(modelId?: string | null, _realmId = "default-agy-realm"): string[] {
    if (!modelId) return [];
    if (isArgonModel(modelId)) return [ARGON_QUOTA_POOL];
    const category = getAgyModelCategory(modelId);
    if (category === "gemini") return ["Gemini Models"];
    if (category === "other") return ["Claude and GPT models"];
    return [];
  }

  getActiveCategory(realmId = "default-agy-realm", excludeConsumerId?: string): {
    category: AgyModelCategory | "mixed" | null;
    categories: AgyModelCategory[];
    activePermits: AgyUsagePermit[];
  } {
    let activePermits = this.repository
      .listPermits(realmId)
      .filter((p) => p.status === "issued" || p.status === "started");
    if (excludeConsumerId) {
      activePermits = activePermits.filter((p) => p.consumer_id !== excludeConsumerId);
    }
    if (activePermits.length === 0) {
      return { category: null, categories: [], activePermits: [] };
    }
    const categories = [...new Set(activePermits.map(inferPermitCategory))].sort();
    const category = categories.includes("unknown") ? "unknown" : categories.length > 1 ? "mixed" : categories[0]!;
    return { category, categories, activePermits };
  }

  private deduplicate<T>(
    scope: string,
    requestId: string,
    payload: unknown,
    action: () => T,
  ): T {
    if (!requestId) throw new AccountServiceError("request_id_required", 400);
    const digest = createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex");
    return this.repository.transaction(() => {
      const key = `${scope}:${requestId}`;
      const previous = this.repository.getRecord<{ digest: string; result: T }>(
        "agy_request",
        key,
      );
      if (previous) {
        if (previous.digest !== digest)
          throw new AccountServiceError("request_id_conflict");
        return previous.result;
      }
      const result = action();
      this.repository.putRecord("agy_request", key, scope, { digest, result });
      return result;
    });
  }

  updateSettings(
    realmId: string,
    patch: AgyAccountSettingsPatch,
    expectedRevision: number,
    requestId: string,
  ): AgyAccountSettings {
    const allowed = AgyAccountSettingsPatchSchema.parse(patch);
    return this.deduplicate(
      `settings:${realmId}`,
      requestId,
      { allowed, expectedRevision },
      () => {
        if (this.automationRealms.has(realmId))
          throw new AccountServiceError("automation_change_in_progress");
        const current = this.initializeSettings(realmId);
        if (current.revision !== expectedRevision)
          throw new AccountServiceError("settings_revision_conflict");
        const updated = AgyAccountSettingsSchema.parse({
          ...current,
          ...allowed,
          maintenance: { ...current.maintenance, ...allowed.maintenance },
          revision: current.revision + 1,
          updated_at: this.clock.toISOString(),
        });
        new Intl.DateTimeFormat("en", {
          timeZone: updated.maintenance.timezone,
        });
        for (const time of [
          updated.maintenance.night_start,
          updated.maintenance.night_end,
          updated.maintenance.local_report_time,
        ])
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
            throw new AccountServiceError("invalid_maintenance_time", 400);
        this.repository.saveSettings(updated);
        return updated;
      },
    );
  }

  getUiPreferences(realmId = "default-agy-realm"): AgyAccountUiPreferences {
    return (
      this.repository.getUiPreferences(realmId) ??
      AgyAccountUiPreferencesSchema.parse({
        realm_id: realmId,
        updated_at: this.clock.toISOString(),
      })
    );
  }

  updateUiPreferences(
    realmId: string,
    patch: AgyAccountUiPreferencesPatch,
  ): AgyAccountUiPreferences {
    const allowed = AgyAccountUiPreferencesPatchSchema.parse(patch);
    const current = this.getUiPreferences(realmId);
    const nextMode = allowed.mode ?? current.mode;
    let nextDirection = allowed.direction ?? current.direction;
    if (allowed.mode !== undefined && allowed.direction === undefined && allowed.mode !== current.mode) {
      nextDirection = allowed.mode === "quota" ? "desc" : "asc";
    }
    let nextOrder = allowed.custom_order ?? current.custom_order;
    if (allowed.custom_order !== undefined) {
      const knownIds = new Set(this.repository.listAccounts(realmId).map((a) => a.id));
      const seen = new Set<string>();
      nextOrder = allowed.custom_order.filter((id) => {
        if (!knownIds.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    }
    const updated = AgyAccountUiPreferencesSchema.parse({
      realm_id: realmId,
      mode: nextMode,
      direction: nextDirection,
      custom_order: nextOrder,
      updated_at: this.clock.toISOString(),
    });
    this.repository.saveUiPreferences(updated);
    return updated;
  }

  cleanStalePendingOperationLocked(realmId: string): boolean {
    let mutated = false;
    const realm = this.repository.getRealm(realmId);
    const now = this.clock.now();

    // 1. 扫描当前 realm 下所有操作，对孤儿 queued/started 操作或已超时非终态操作进行自动取消与收敛
    const operations = this.repository.listOperations(realmId);
    for (const op of operations) {
      if (["completed", "failed", "cancelled"].includes(op.phase)) continue;
      // A captured credential is a durable rollback intent. Only reconciliation
      // may settle it after checking the credential; a timeout is not proof.
      if (op.before_secret_ref) continue;

      const isExpired = !["committed", "recovering"].includes(op.phase) &&
        Boolean(op.deadline_at && new Date(op.deadline_at).getTime() < now);
      const isOrphaned = realm ? realm.pending_operation_id !== op.operation_id : true;
      const isBlocked = op.phase === "blocked";

      if (isExpired || (isOrphaned && (op.phase === "queued" || op.phase === "started")) || (isBlocked && isOrphaned)) {
        op.phase = "cancelled";
        op.completed_at = this.clock.toISOString();
        op.error = op.error ?? (isExpired ? "operation_timed_out" : "orphaned_operation_cancelled");
        op.revision++;
        this.repository.saveOperation(op);
        mutated = true;
      }
    }

    // 2. 检查 realm.pending_operation_id 自身是否失步或超时
    if (realm && realm.pending_operation_id) {
      const op = this.repository.getOperation(realm.pending_operation_id);
      const isStale =
        !op ||
        ["completed", "failed", "cancelled"].includes(op.phase) ||
        (!op.before_secret_ref && op.phase === "blocked") ||
        (!op.before_secret_ref && !["committed", "recovering"].includes(op.phase) &&
          op.deadline_at && new Date(op.deadline_at).getTime() < now);

      if (isStale) {
        if (op && !["completed", "failed", "cancelled"].includes(op.phase)) {
          op.phase = "cancelled";
          op.completed_at = this.clock.toISOString();
          op.error = op.error ?? "operation_stale_or_blocked";
          op.revision++;
          this.repository.saveOperation(op);
        }
        realm.pending_operation_id = null;
        // Never erase a credential/ownership blocker through housekeeping.
        realm.revision++;
        this.repository.saveRealm(realm);
        mutated = true;
      }
    }

    return mutated;
  }

  updateAccount(
    realmId: string,
    accountId: string,
    patch: { alias?: string; enabled?: boolean },
    expectedRevision: number,
    requestId: string,
  ) {
    const value = z
      .object({
        alias: z.string().min(1).optional(),
        enabled: z.boolean().optional(),
      })
      .strict()
      .parse(patch);
    return this.deduplicate(
      `account:${accountId}`,
      requestId,
      { value, expectedRevision },
      () => {
        const account = this.repository.getAccount(realmId, accountId);
        if (!account) throw new AccountServiceError("account_not_found", 404);
        if (account.revision !== expectedRevision)
          throw new AccountServiceError("account_revision_conflict");
        this.cleanStalePendingOperationLocked(realmId);
        const realm = this.repository.getRealm(realmId);
        if (realm?.pending_operation_id)
          throw new AccountServiceError("operation_in_progress");
        if (value.enabled === false && realm?.active_account_id === accountId)
          throw new AccountServiceError("account_in_use");
        if (value.alias !== undefined) account.alias = value.alias;
        if (value.enabled === false && account.state !== "disabled") {
          account.state_before_disabled = account.state;
          account.state = "disabled";
        }
        if (value.enabled === true && account.state === "disabled")
          account.state = account.state_before_disabled ?? "pending_quota";
        account.revision++;
        this.repository.saveAccount(account);
        return AgyAccountDtoSchema.parse(account);
      },
    );
  }

  updatePolicy(
    workflowId: string,
    patch: Record<string, unknown>,
    expectedRevision: number,
    requestId: string,
  ) {
    const value = AgyAccountPolicyPatchSchema.parse(patch);
    return this.deduplicate(
      `policy:${workflowId}`,
      requestId,
      { value, expectedRevision },
      () => {
        const current = this.repository.getPolicy(workflowId);
        if ((current?.revision ?? 0) !== expectedRevision)
          throw new AccountServiceError("policy_revision_conflict");
        const next = AgyAccountPolicySchema.parse({
          ...current,
          ...value,
          workflow_id: workflowId,
          revision: (current?.revision ?? 0) + 1,
          created_at: this.clock.toISOString(),
        });
        this.repository.savePolicy(next);
        return next;
      },
    );
  }

  private managementSelectionContext(realmId: string, modelId?: string | null): AgyManagementSelectionContext {
    const active = this.getActiveCategory(realmId);
    const model = active.category === "mixed" ? null : active.activePermits.length
      ? active.activePermits.find(permit => permit.model_id)?.model_id ?? null
      : modelId ?? this.repository.getSettings(realmId)?.standalone_model_id ?? null;
    const category = active.activePermits.length ? active.category : model ? getAgyModelCategory(model) : null;
    return {
      model_id: model,
      category,
      categories: active.activePermits.length ? active.categories : category ? [category as AgyModelCategory] : [],
      source: active.activePermits.length ? "active_category" : model ? "standalone_model" : "none",
      required_pool_ids: [...new Set([
        ...(active.activePermits.length ? active.activePermits.flatMap(permit => this.resolveModelPools(permit.model_id))
          : this.resolveModelPools(model)), "global",
      ])],
    };
  }

  getPresentation(realmId = "default-agy-realm") {
    const settings =
        this.repository.getSettings(realmId) ??
        AgyAccountSettingsSchema.parse({
          realm_id: realmId,
          updated_at: this.clock.toISOString(),
        }),
      realm = this.repository.getRealm(realmId);
    const storedAccounts = this.repository.listAccounts(realmId);
    const mismatchedIds = new Set(storedAccounts.filter(hasAccountIdentityMismatch).map(a => a.id));
    const nowMs = this.clock.now();
    const accounts = storedAccounts.map(a => mismatchedIds.has(a.id)
      ? { ...a, state: "reauth_required" as const } : a),
      rawSnapshots = this.repository.listQuotaSnapshots(realmId).filter(s => !mismatchedIds.has(s.account_id));
    const snapshots = rawSnapshots.filter(snapshot => !isArgonQuotaPool(snapshot.pool_id));
    const displayAccounts = accounts.map(account => ({
      ...account,
      state: account.auth.quota_verification_pending && ["ready", "waiting_quota", "pending_quota"].includes(account.state)
        ? "pending_quota" as const : resolveEffectiveAccountState(account, snapshots, nowMs),
      saved_credential_status: mismatchedIds.has(account.id) ? "needs_update" as const
        : account.state !== "reauth_required" ? "available" as const
        : account.auth.last_local_auth_failure_revision === account.credential_revision
          ? "needs_update" as const : "unverified" as const,
    }));
    const active = this.getActiveCategory(realmId);
    const activeCat = active.category;
    const context = this.managementSelectionContext(realmId);
    const pending = realm?.pending_operation_id ? this.repository.getOperation(realm.pending_operation_id) : undefined;
    const quotaTrigger = pending?.quota_trigger ?? (realm?.active_account_id
      ? this.repository.getQuotaTrigger(realmId, realm.active_account_id, realm.auth_epoch,
        context.source === "active_category" || context.model_id ? context.required_pool_ids : undefined) : undefined);
    const pools = quotaTrigger && AGY_MODEL_POOL_IDS.includes(quotaTrigger.pool_id)
      ? [...new Set([...context.required_pool_ids, quotaTrigger.pool_id])] : context.required_pool_ids;
    const selection = selectCandidates(accounts, rawSnapshots, pools, nowMs, {
      quota_trigger: quotaTrigger,
      required_model_ids: context.source === "active_category"
        ? [...new Set(this.getActiveCategory(realmId).activePermits.flatMap(permit => permit.model_id ? [permit.model_id] : []))]
        : context.model_id ? [context.model_id] : [],
      ...(this.cachedExecutableFingerprint
        ? { current_executable_fingerprint: this.cachedExecutableFingerprint }
        : {}),
      reset_clock_skew_seconds: settings.reset_clock_skew_seconds,
      active_category: context.category,
    });
    const { active_secret_ref: _secret, blocked_probe: _probe, ...publicRealm } = realm ?? {};
    return {
      accounts: displayAccounts.map((a) => AgyAccountDtoSchema.parse(a)),
      snapshots,
      realm: publicRealm,
      settings,
      ui_preferences: this.getUiPreferences(realmId),
      selection_context: context,
      quota_trigger: quotaTrigger,
      active_category: activeCat,
      active_categories: active.categories,
      candidates: selection.ranked_candidates,
      excluded_accounts: selection.excluded_accounts,
      next_eligible_at: selection.next_eligible_at,
      required_pool_ids: pools,
      model_id: context.model_id,
      capability: {
        supported: this.capabilitySnapshot?.supported ?? false,
        reason: this.capabilitySnapshot?.reason,
        snapshot: this.getCapabilitySnapshot(),
      },
    };
  }

  async syncActiveAccountFromHost(realmId = "default-agy-realm") {
    return this.coordinator.enqueue(() => this.syncActiveAccountFromHostLocked(realmId));
  }

  async checkActiveAccount(realmId = "default-agy-realm") {
    if (this.activeQuotaAttemptRealm === realmId) {
      return { status: "unconfirmed" as const, account_id: this.repository.getRealm(realmId)?.active_account_id };
    }
    return this.coordinator.enqueue(async () => {
      const current = this.repository.getRealm(realmId);
      if (current?.pending_operation_id || current?.phase === "blocked")
        return { status: "unconfirmed" as const, account_id: current.active_account_id };
      const result = await this.syncActiveAccountFromHostLocked(realmId);
      return { status: result.matched ? "verified" as const : "unconfirmed" as const,
        account_id: result.active_account_id };
    }, "background");
  }

  async reconcileCancelledSwitch(realmId: string, operationId: string): Promise<OperationReceipt> {
    return this.coordinator.enqueue(async () => {
      const op = this.repository.getOperation(operationId);
      const realm = this.repository.getRealm(realmId);
      if (!op || op.realm_id !== realmId) throw new AccountServiceError("operation_not_found", 404);
      if (op.completed_at) return { operation_id: op.operation_id, revision: op.revision, phase: op.phase };
      if (this.canPreserveCurrentLogin(realm, op)) return this.preserveCurrentLoginLocked(realm!, op);
      if (this.closing || !realm || realm.pending_operation_id !== operationId ||
          !["switch", "probe"].includes(op.kind) || !op.cancel_requested || op.phase !== "blocked" ||
          realm.last_error !== "external_change" || !op.before_secret_ref ||
          this.repository.getFinalAccountCommit(operationId))
        throw new AccountServiceError("operation_not_recoverable");
      if (!this.authHost.isDomainLockHeld(realmId)) throw new AccountServiceError("domain_lock_lost");
      await this.reconciler.reconcilePermits(realmId);
      if (this.repository.listPermits(realmId).some(p => p.status !== "released") ||
          (await this.processHost.listManagedProcesses(realmId)).length ||
          (await this.processHost.findExternalAgyProcesses()).length)
        throw new AccountServiceError("account_identity_in_use");

      const inspection = await this.authHost.inspectActive(realmId);
      const email = inspection.auth?.email?.trim().toLowerCase();
      const matches = this.repository.listAccounts(realmId).filter(account =>
        inspection.exists && email && account.identity.email.trim().toLowerCase() === email &&
        (!account.identity.subject || !inspection.auth?.subject || account.identity.subject === inspection.auth.subject));
      if (matches.length !== 1) throw new AccountServiceError("identity_unverified");
      let account = matches[0]!;
      let capture = await this.captureUsageCredential(realmId, account);
      const isCandidate = account.id !== op.before_account_id && account.id === op.install_target_account_id;
      if (isCandidate) {
        const before = op.before_account_id && this.repository.getAccount(realmId, op.before_account_id);
        if (!before) throw new AccountServiceError("identity_unverified");
        if (!this.authHost.isDomainLockHeld(realmId) ||
            (await this.processHost.findExternalAgyProcesses()).length ||
            this.repository.listPermits(realmId).some(p => p.status !== "released") ||
            !(await this.authHost.compareActive(realmId, capture.secret_ref)))
          throw new AccountServiceError("external_change");
        await this.authHost.restoreBackup(realmId, op.before_secret_ref, capture.secret_ref);
        if (!(await this.authHost.compareActive(realmId, op.before_secret_ref)))
          throw new AccountServiceError("rollback_verification_failed");
        account = before;
        capture = await this.captureUsageCredential(realmId, before);
      }
      if (!this.authHost.isDomainLockHeld(realmId) ||
          !(await this.authHost.compareActive(realmId, capture.secret_ref)))
        throw new AccountServiceError("external_change");
      const current = this.repository.getRealm(realmId);
      const latest = this.repository.getOperation(operationId);
      if (!current || current.pending_operation_id !== operationId ||
          latest?.phase !== "blocked" || !latest.cancel_requested)
        throw new AccountServiceError("operation_not_recoverable");
      this.repository.transaction(() => {
        this.saveCapture(realmId, account.id, capture);
        current.active_account_id = account.id;
        current.active_secret_ref = capture.secret_ref;
        current.auth_epoch = Math.max(current.auth_epoch, latest.install_epoch ?? 0) + 1;
        current.last_capture_at = this.clock.toISOString();
        current.last_error = undefined;
        current.service_state = current.desired_enabled ? "running" : "stopping";
        current.phase = "idle";
        current.revision++;
        this.repository.saveRealm(current);
        this.discardCancelledSwitchRetries(latest);
        latest.retry_at = undefined;
        latest.result = {
          ...latest.result, active_account_id: account.id, auth_epoch: current.auth_epoch,
          outcome: account.id === latest.before_account_id ? "restored" : "current_login_synced",
        };
        this.finishOperation(latest, "cancelled");
      });
      this.discardOperationWait(latest);
      return { operation_id: latest.operation_id, revision: latest.revision, phase: latest.phase };
    }, "interactive");
  }

  canPreserveCurrentLogin(realm: AgyRealm | null | undefined, op: AgyAccountOperation): boolean {
    return !this.closing && realm?.pending_operation_id === op.operation_id && op.phase === "blocked" &&
      ["probe", "maintenance", "reauth"].includes(op.kind) && !!op.before_secret_ref &&
      !op.consumer_refs.length && !op.workflow_id && !op.consumer_id &&
      ["account_identity_in_use", "external_change", "account_identity_mismatch"].includes(realm.last_error ?? "") &&
      !this.repository.getFinalAccountCommit(op.operation_id);
  }

  private async preserveCurrentLoginLocked(realm: AgyRealm, op: AgyAccountOperation): Promise<OperationReceipt> {
    const realmId = realm.realm_id;
    if (!this.authHost.isDomainLockHeld(realmId)) throw new AccountServiceError("domain_lock_lost");
    await this.reconciler.reconcilePermits(realmId);
    if ((await this.processHost.listManagedProcesses(realmId)).length ||
        this.repository.listPermits(realmId).some(p => p.status !== "released"))
      throw new AccountServiceError("account_identity_in_use");
    const inspection = await this.authHost.inspectActive(realmId);
    const email = inspection.auth?.email?.trim().toLowerCase();
    const accounts = this.repository.listAccounts(realmId).filter(account =>
      inspection.exists && email && account.identity.email.trim().toLowerCase() === email &&
      (!account.identity.subject || !inspection.auth?.subject || account.identity.subject === inspection.auth.subject));
    if (accounts.length !== 1) throw new AccountServiceError("identity_unverified");
    const account = accounts[0]!;
    const capture = await this.captureUsageCredential(realmId, account);
    if (!(await this.authHost.compareActive(realmId, capture.secret_ref)) ||
        !this.authHost.isDomainLockHeld(realmId))
      throw new AccountServiceError("external_change");
    const current = this.repository.getRealm(realmId);
    const latest = this.repository.getOperation(op.operation_id);
    if (!current || latest?.revision !== op.revision || !this.canPreserveCurrentLogin(current, latest) ||
        this.repository.getAccount(realmId, account.id)?.revision !== account.revision ||
        this.repository.listPermits(realmId).some(p => p.status !== "released"))
      throw new AccountServiceError("operation_not_recoverable");
    this.repository.transaction(() => {
      this.saveCapture(realmId, account.id, capture, capture.secret_ref !== account.secret_ref);
      current.active_account_id = account.id;
      current.active_secret_ref = capture.secret_ref;
      current.auth_epoch = Math.max(current.auth_epoch, latest.install_epoch ?? 0) + 1;
      current.last_capture_at = this.clock.toISOString();
      current.last_error = undefined;
      current.service_state = current.desired_enabled ? "running" : "stopping";
      current.phase = "idle";
      current.revision++;
      this.repository.saveRealm(current);
      latest.error = undefined;
      latest.retry_at = undefined;
      latest.result = { ...latest.result, active_account_id: account.id,
        auth_epoch: current.auth_epoch, outcome: "current_login_synced" };
      this.finishOperation(latest, "cancelled");
    });
    return { operation_id: latest.operation_id, revision: latest.revision, phase: latest.phase };
  }

  private async syncActiveAccountFromHostLocked(realmId = "default-agy-realm", signal?: AbortSignal): Promise<{
    active_account_id: string | null;
    matched: boolean;
    email?: string;
  }> {
    let realm = this.repository.getRealm(realmId);
    if (!realm) {
      realm = {
        realm_id: realmId,
        owner: "devflow",
        active_account_id: null,
        auth_epoch: 0,
        phase: "idle",
        revision: 1,
        service_state: "stopped",
        desired_enabled: false,
        control_generation: 0,
      };
      this.repository.saveRealm(realm);
    }

    if (realm.pending_operation_id) return { active_account_id: realm.active_account_id, matched: false };

    let temporaryLockRelease: (() => Promise<void>) | undefined;
    if (!this.authHost.isDomainLockHeld(realmId)) {
      try {
        const lockRes = await this.authHost.acquireDomainLock(realmId);
        if (lockRes.acquired && lockRes.release) {
          temporaryLockRelease = lockRes.release;
        } else {
          return { active_account_id: realm.active_account_id, matched: false };
        }
      } catch {
        return { active_account_id: realm.active_account_id, matched: false };
      }
    }

    try {
      signal?.throwIfAborted();
      const expectedSecretRef = realm.active_secret_ref;
      const inspection = await this.authHost.inspectActive(realmId, expectedSecretRef ?? undefined);
      signal?.throwIfAborted();
      // A switch can be accepted while a host RPC is in flight. Never overwrite
      // its reservation with the realm snapshot taken before that await.
      realm = this.repository.getRealm(realmId)!;
      if (realm.pending_operation_id)
        return { active_account_id: realm.active_account_id, matched: false };
      if (!inspection.exists) {
        if (realm.active_account_id) {
          realm.active_account_id = null;
          realm.active_secret_ref = undefined;
          realm.auth_epoch++;
          realm.revision++;
          this.repository.saveRealm(realm);
        }
        return { active_account_id: null, matched: false };
      }

      let activeEmail = inspection.auth?.email?.trim().toLowerCase();
      const activeSubject = inspection.auth?.subject?.trim();
      const accounts = this.repository.listAccounts(realmId);
      let matched: AgyAccount | undefined;
      if (inspection.matches_expected_ref && realm.active_secret_ref === expectedSecretRef && realm.active_account_id) {
        const expectedAccountId = realm.active_account_id;
        const expectedAcc = accounts.find((a) => a.id === expectedAccountId);
        const emailMatches =
          !activeEmail ||
          (expectedAcc && activeEmail === expectedAcc.identity.email.trim().toLowerCase());
        const subjectMatches =
          !activeSubject ||
          !expectedAcc?.identity.subject ||
          activeSubject === expectedAcc.identity.subject;
        if (expectedAcc && expectedAcc.secret_ref === expectedSecretRef &&
            !hasAccountIdentityMismatch(expectedAcc) && emailMatches && subjectMatches) {
          matched = expectedAcc;
        }
      }
      if (!matched) {
        for (const account of accounts) {
          signal?.throwIfAborted();
          if (hasAccountIdentityMismatch(account)) continue;
          // A saved blob may have been mislabelled by an older quota refresh.
          // Matching its bytes must not override a contradictory real identity.
          if (activeEmail && activeEmail !== account.identity.email.trim().toLowerCase()) continue;
          if (activeSubject && account.identity.subject && activeSubject !== account.identity.subject) continue;
          if (await this.authHost.compareActive(realmId, account.secret_ref)) {
            matched = account;
            break;
          }
        }
      }

      if (!matched && !activeEmail) {
        try {
          signal?.throwIfAborted();
          const probed = await this.probe.probeIdentity(signal ? { signal } : undefined);
          if (probed?.email) {
            activeEmail = probed.email.trim().toLowerCase();
          }
        } catch (error) {
          if (signal && (error as { code?: string })?.code === "PROCESS_STOP_UNCONFIRMED") throw error;
          signal?.throwIfAborted();
          // ignore probe error
        }
      }

      // 若二进制凭据已刷新，但邮箱与已管理账号一致，自动同步最新凭据引用并自愈登录失效状态
      if (!matched && activeEmail) {
        signal?.throwIfAborted();
        const byEmail = accounts.find(
          (a) => a.identity.email.trim().toLowerCase() === activeEmail,
        );
        if (byEmail) {
          try {
            const captured = await this.authHost.captureActive(realmId, byEmail.id);
            if (captured.auth?.email?.trim().toLowerCase() !== activeEmail) throw new AccountServiceError("external_change");
            if (!(await this.authHost.compareActive(realmId, captured.secret_ref))) throw new AccountServiceError("external_change");
            signal?.throwIfAborted();
            this.saveCapture(realmId, byEmail.id, captured, true);
            matched = this.repository.getAccount(realmId, byEmail.id) ?? byEmail;
          } catch {
            // ignore
          }
        } else {
          // 若用户在外部 CLI 登录了全新账号，自动将其收录到账号池并设为当前活动账号
          try {
            const newId = `acc_${randomUUID()}`;
            const captured = await this.authHost.captureActive(realmId, newId);
            signal?.throwIfAborted();
            if (captured.auth?.email?.trim().toLowerCase() !== activeEmail) throw new AccountServiceError("external_change");
            const nowIso = this.clock.toISOString();
            const newAcc: AgyAccount = {
              id: newId,
              realm_id: realmId,
              revision: 1,
              alias: activeEmail.split("@")[0] || activeEmail,
              identity: {
                email: activeEmail,
                ...(inspection.auth?.subject ? { subject: inspection.auth.subject } : {}),
                verified_at: nowIso,
              },
              secret_ref: captured.secret_ref,
              credential_revision: captured.credential_revision,
              state: "pending_quota",
              enrolled_at: nowIso,
              auth: {
                has_refresh_credential: captured.auth?.has_refresh_credential ?? null,
                refresh_expiry_source: captured.auth?.refresh_expiry_source ?? "not_provided",
                access_expires_at: captured.auth?.access_expires_at,
                refresh_expires_at: captured.auth?.refresh_expires_at,
                metadata_status: "unverified",
                quota_verification_pending: true,
                email: activeEmail,
                ...(inspection.auth?.subject ? { subject: inspection.auth.subject } : {}),
              },
            };
            this.repository.saveAccount(newAcc);
            matched = newAcc;
          } catch {
            // ignore
          }
        }
      }

      signal?.throwIfAborted();
      realm = this.repository.getRealm(realmId)!;
      if (realm.pending_operation_id)
        return { active_account_id: realm.active_account_id, matched: false };
      if (matched) {
        if (
          realm.active_account_id !== matched.id ||
          realm.active_secret_ref !== matched.secret_ref
        ) {
          // Refreshing the same authenticated account's token is not a switch.
          // Advancing the epoch here invalidates every still-running consumer
          // and makes their later quota failures ineligible for auto recovery.
          const sameIdentity = realm.active_account_id === matched.id &&
            activeEmail?.trim() === matched.identity.email.trim().toLowerCase() &&
            (!inspection.auth?.subject || !matched.identity.subject ||
              inspection.auth.subject === matched.identity.subject);
          realm.active_account_id = matched.id;
          realm.active_secret_ref = matched.secret_ref;
          if (!sameIdentity) realm.auth_epoch++;
          realm.revision++;
          this.repository.saveRealm(realm);
        }
        return { active_account_id: matched.id, matched: true, email: matched.identity.email };
      } else {
        if (realm.active_account_id !== null) {
          realm.active_account_id = null;
          realm.active_secret_ref = undefined;
          realm.auth_epoch++;
          realm.revision++;
          this.repository.saveRealm(realm);
        }
        return { active_account_id: null, matched: false, email: activeEmail };
      }
    } finally {
      if (temporaryLockRelease) {
        try {
          await temporaryLockRelease();
        } catch {
          // ignore
        }
      }
    }
  }

  private quotaRefreshes = new Map<string, {
    state: QuotaRefreshState; abort: AbortController; pending: Promise<QuotaRefreshResult>;
  }>();
  private activeQuotaAttemptRealm?: string;
  private nextQuotaCheck = new Map<string, number>();
  private backgroundProbeAbort?: AbortController;
  private beginBackgroundProbe(realmId: string, timeoutMs = 15000) {
    if (this.repository.getRealm(realmId)?.last_error === "process_stop_unconfirmed")
      throw new AccountServiceError("process_stop_unconfirmed");
    const abort = new AbortController(); this.backgroundProbeAbort = abort;
    const deadline = setTimeout(() => abort.abort(new AccountServiceError("quota_refresh_timeout")), timeoutMs);
    return { abort, finish: () => { clearTimeout(deadline); if (this.backgroundProbeAbort === abort) this.backgroundProbeAbort = undefined; } };
  }
  private probeExitConfirmed(realm: AgyRealm): boolean {
    const job = realm.blocked_probe;
    if (!job || realm.phase !== "blocked" || realm.last_error !== "process_stop_unconfirmed" ||
        realm.pending_operation_id || realm.service_state === "blocked") return false;
    const record = this.repository.getRecord<{
      id: string; attempt_id: string; status: string; confirmed: boolean;
      identity?: { id: string; attempt_id: string };
    }>("process_record", job.id);
    return record?.id === job.id && record.attempt_id === job.attempt_id &&
      record.identity?.id === job.id && record.identity.attempt_id === job.attempt_id &&
      record.confirmed === true && (record.status === "exited" || record.status === "failed");
  }

  // Called only under the domain lock and coordinator. Missing evidence must
  // never unblock a switch, a login, or an unrelated process with a reused PID.
  private reconcileProbeExit(realmId: string) {
    const realm = this.repository.getRealm(realmId);
    if (!realm || realm.last_error !== "process_stop_unconfirmed") return true;
    if (!this.authHost.isDomainLockHeld(realmId) || !this.probeExitConfirmed(realm)) return false;
    this.repository.saveRealm({ ...realm, phase: "idle", last_error: undefined,
      blocked_probe: undefined, revision: realm.revision + 1 });
    return true;
  }

  private retainUnconfirmedProbe(realmId: string, error: unknown, release?: () => Promise<void>): boolean {
    if (!/PROCESS_STOP_UNCONFIRMED/i.test(String((error as any)?.code ?? (error as any)?.message ?? error))) return false;
    const realm = this.repository.getRealm(realmId);
    if (realm) {
      if (realm.last_error !== "process_stop_unconfirmed") {
        const job = (error as { probeJob?: AgyRealm["blocked_probe"] }).probeJob;
        realm.blocked_probe = !realm.pending_operation_id && job?.id && job.attempt_id ? job : undefined;
      }
      realm.phase = "blocked"; realm.last_error = "process_stop_unconfirmed"; realm.revision++;
      this.repository.saveRealm(realm);
      const operation = realm.pending_operation_id && this.repository.getOperation(realm.pending_operation_id);
      if (operation && !operation.completed_at) this.repository.saveOperation({ ...operation, phase: "blocked", error: "process_stop_unconfirmed", revision: operation.revision + 1 });
    }
    if (release) { this.domainLockRelease ??= release; this.ownedRealms.add(realmId); }
    return true;
  }
  getQuotaRefresh(realmId = "default-agy-realm") {
    const state = this.repository.getRecord<QuotaRefreshState>("agy_quota_refresh", realmId) ?? null;
    if (state?.status === "running" && this.quotaRefreshes.get(realmId)?.state.id !== state.id) {
      return { ...state, status: "failed" as const, phase: undefined, pending_account_ids: [], error: "refresh_interrupted" };
    }
    return state;
  }

  requestQuotaRefresh(realmId = "default-agy-realm", force = false, scope: "active_only" | "all" = "active_only") {
    const realm = this.repository.getRealm(realmId);
    const account = realm?.active_account_id ?? undefined;
    const existingState = this.getQuotaRefresh(realmId);
    const running = this.quotaRefreshes.get(realmId)?.state;
    if (running && running.account_id === account && running.auth_epoch === realm?.auth_epoch) return existingState;
    if (realm?.last_error === "process_stop_unconfirmed" && existingState?.status === "failed" &&
        existingState.error === realm.last_error && existingState.account_id === account &&
        existingState.auth_epoch === realm.auth_epoch && !this.probeExitConfirmed(realm)) return existingState;
    const saved = account ? this.repository.getAccount(realmId, account) : undefined;
    const snapshots = account ? this.repository.listQuotaSnapshots(realmId, account) : [];
    const recent = (at: string) => this.clock.now() - Date.parse(at) < 60_000;
    const recentlyRefreshed = (existingState?.status === "succeeded" || existingState?.status === "partial") &&
      existingState.account_id === account && existingState.auth_epoch === realm?.auth_epoch &&
      existingState.finished_at && recent(existingState.finished_at);
    if (!running && scope === "active_only" && !force && realm?.last_error !== "process_stop_unconfirmed" &&
        existingState?.error !== "process_stop_unconfirmed" && saved?.state !== "reauth_required" &&
        !saved?.auth.quota_verification_pending && snapshots.length > 0 &&
        (recentlyRefreshed || snapshots.every(snapshot => snapshot.auth_epoch === realm?.auth_epoch &&
          snapshot.capability_verified && recent(snapshot.observed_at))))
      return { status: "fresh" as const, account_id: account, pending_account_ids: [] as string[] };
    void this.syncAndRefreshQuotas(realmId, scope).catch(() => {});
    return this.getQuotaRefresh(realmId);
  }

  /** Read the native list under one account identity, never rotate other accounts. */
  async readActiveModelSnapshot(
    realmId = "default-agy-realm",
    expected?: { accountId?: string; authEpoch?: number; credentialRevision?: number },
  ): Promise<{
    native_ids: string[];
    observed_at: string;
    realm_id: string;
    account_id: string;
    auth_epoch: number;
    credential_revision: number;
    executable_fingerprint: string;
    cli_version: string;
  }> {
    return this.coordinator.enqueue(async () => {
      if (!this.probe.probeModels) throw new AccountServiceError("model_catalog_unavailable");
      const { abort, finish } = this.beginBackgroundProbe(realmId, 45000);
      let release: (() => Promise<void>) | undefined;
      try {
        if (!this.authHost.isDomainLockHeld(realmId)) {
          const lock = await this.authHost.acquireDomainLock(realmId);
          if (!lock.acquired) throw new AccountServiceError("domain_lock_not_held");
          release = lock.release;
        }
        await this.syncActiveAccountFromHostLocked(realmId);
        const realm = this.repository.getRealm(realmId);
        const account = realm?.active_account_id ? this.repository.getAccount(realmId, realm.active_account_id) : undefined;
        if (!realm || !account || realm.pending_operation_id) throw new AccountServiceError("account_identity_unresolved");
        if (
          expected &&
          ((expected.accountId && expected.accountId !== account.id) ||
            (expected.authEpoch !== undefined && expected.authEpoch !== realm.auth_epoch) ||
            (expected.credentialRevision !== undefined && expected.credentialRevision !== account.credential_revision))
        ) {
          throw new AccountServiceError("account_identity_changed");
        }
        const models = await this.probe.probeModels({ account_id: account.id, credential_revision: account.credential_revision, timeoutMs: 30000, signal: abort.signal });
        abort.signal.throwIfAborted();
        const observed = await this.authHost.inspectActive(realmId);
        if (observed.auth?.email?.trim().toLowerCase() !== account.identity.email.trim().toLowerCase() ||
            account.identity.subject && observed.auth?.subject && observed.auth.subject !== account.identity.subject)
          throw new AccountServiceError("account_identity_changed");
        const preCaptureRealm = this.repository.getRealm(realmId);
        const preCaptureAccount = this.repository.getAccount(realmId, account.id);
        if (
          !preCaptureRealm || !preCaptureAccount ||
          preCaptureRealm.active_account_id !== account.id ||
          preCaptureRealm.auth_epoch !== realm.auth_epoch ||
          preCaptureRealm.pending_operation_id ||
          (expected?.credentialRevision !== undefined && preCaptureAccount.credential_revision !== expected.credentialRevision)
        ) {
          throw new AccountServiceError("account_identity_changed");
        }
        const captured = await this.captureUsageCredential(realmId, account);
        const current = this.repository.getRealm(realmId);
        if (current?.active_account_id !== account.id || current.auth_epoch !== realm.auth_epoch || current.pending_operation_id)
          throw new AccountServiceError("account_identity_changed");
        this.saveCapture(realmId, account.id, captured);
        const latest = this.repository.getAccount(realmId, account.id)!;
        const storedModels = {
          ...models,
          credential_revision: models.credential_revision ?? latest.credential_revision,
        };
        this.repository.saveAccount({ ...latest, models: storedModels, revision: latest.revision + 1 });
        current.active_secret_ref = captured.secret_ref;
        current.revision++;
        this.repository.saveRealm(current);
        return {
          native_ids: storedModels.native_ids,
          observed_at: storedModels.observed_at,
          realm_id: realmId,
          account_id: account.id,
          auth_epoch: current.auth_epoch,
          credential_revision: latest.credential_revision,
          executable_fingerprint: storedModels.executable_fingerprint,
          cli_version: storedModels.cli_version,
        };
      } catch (error) {
        if (this.retainUnconfirmedProbe(realmId, error, release)) release = undefined;
        throw error;
      } finally { finish(); await release?.(); }
    });
  }

  /** Read the native list under one account identity, never rotate other accounts. */
  async readActiveModelIds(realmId = "default-agy-realm"): Promise<string[]> {
    const snapshot = await this.readActiveModelSnapshot(realmId);
    return snapshot.native_ids;
  }

  syncAndRefreshQuotas(realmId = "default-agy-realm", _scope: "active_only" | "all" = "active_only") {
    if (this.closing) return Promise.reject(new AccountServiceError("account_service_closing"));
    const realm = this.repository.getRealm(realmId);
    const accountId = realm?.active_account_id ?? undefined;
    const existing = this.quotaRefreshes.get(realmId);
    if (existing && existing.state.account_id === accountId && existing.state.auth_epoch === realm?.auth_epoch)
      return existing.pending;

    existing?.abort.abort();
    const abort = new AbortController();
    const state: QuotaRefreshState = {
      id: randomUUID(), status: "running", phase: "queued", scope: "active_only",
      account_id: accountId, auth_epoch: realm?.auth_epoch,
      pending_account_ids: accountId ? [accountId] : [],
      started_at: this.clock.toISOString(),
    };
    const attempts: QuotaRefreshAttempt[] = [];
    const deadline = setTimeout(() => abort.abort(new AccountServiceError("quota_refresh_timeout")), QUOTA_REFRESH_TIMEOUT_MS);
    this.repository.putRecord("agy_quota_refresh", realmId, realmId, state);
    const pending = this.refreshActiveQuota(realmId, state, attempts, abort.signal).then(refreshErrors => {
      state.status = refreshErrors.length ? "failed" : state.unreturned_pool_ids?.length ? "partial" : "succeeded";
      state.refresh_errors = refreshErrors;
      return { ...this.getPresentation(realmId), refresh_scope: "active_only" as const, refresh_errors: refreshErrors,
        unreturned_pool_ids: state.unreturned_pool_ids };
    }, error => {
      state.status = error?.name === "AbortError" ? "cancelled" : "failed";
      if (state.status === "cancelled")
        return { ...this.getPresentation(realmId), refresh_scope: "active_only" as const, refresh_errors: [] };
      state.error = error instanceof AccountServiceError ? error.code
        : String(error?.code ?? error?.message ?? "").toLowerCase() === "process_stop_unconfirmed"
          ? "process_stop_unconfirmed" : "quota_refresh_failed";
      throw error;
    }).finally(() => {
      clearTimeout(deadline);
      state.phase = undefined;
      state.pending_account_ids = [];
      state.finished_at = this.clock.toISOString();
      this.writeQuotaRefreshState(realmId, state);
      if (this.quotaRefreshes.get(realmId)?.state === state) this.quotaRefreshes.delete(realmId);
      this.saveQuotaRefreshAudit(realmId, state, "quota_refresh_finished", {
        status: state.status, reason: state.error ?? state.refresh_errors?.[0]?.error,
        unreturned_pool_ids: state.unreturned_pool_ids,
        queued_at: state.started_at, finished_at: state.finished_at, attempts,
      });
    });
    this.quotaRefreshes.set(realmId, { state, abort, pending });
    return pending;
  }

  private writeQuotaRefreshState(realmId: string, state: QuotaRefreshState) {
    if (this.repository.getRecord<QuotaRefreshState>("agy_quota_refresh", realmId)?.id === state.id)
      this.repository.putRecord("agy_quota_refresh", realmId, realmId, state);
  }

  private saveQuotaRefreshAudit(realmId: string, state: QuotaRefreshState, action: string, details: Record<string, unknown>) {
    this.repository.saveAudit({ audit_id: randomUUID(), realm_id: realmId, account_id: state.account_id,
      event_seq: (this.repository.listAudits(realmId, 1)[0]?.event_seq ?? 0) + 1,
      action, details: { refresh_id: state.id, ...details }, timestamp: this.clock.toISOString() });
  }

  private async quotaRotationBusy(realmId: string): Promise<boolean> {
    if (this.repository.listPermits(realmId).some(permit => permit.status !== "released")) return true;
    if ((await this.processHost.listManagedProcesses(realmId)).length ||
        (await this.processHost.findExternalAgyProcesses()).length) return true;
    const occupancy = await Promise.all(this.consumers.map(consumer => consumer.listOccupancy()));
    return occupancy.some(items => items.length > 0) ||
      this.repository.listPermits(realmId).some(permit => permit.status !== "released");
  }

  private async refreshActiveQuota(realmId: string, state: QuotaRefreshState, attempts: QuotaRefreshAttempt[], signal: AbortSignal) {
    for (let attempt = 1, failures = 0; ; attempt++) {
      signal.throwIfAborted();
      const preempted = new AbortController();
      const attemptSignal = AbortSignal.any([signal, preempted.signal]);
      let trace: QuotaRefreshAttempt | undefined;
      try {
        const unreturnedPoolIds = await this.coordinator.enqueue(async () => {
          this.activeQuotaAttemptRealm = realmId;
          trace = { attempt, started_at: this.clock.toISOString() };
          attempts.push(trace);
          state.phase = "starting";
          this.writeQuotaRefreshState(realmId, state);
          try {
            return await this.observeActiveQuota(realmId, state, trace, attemptSignal);
          } finally {
            this.activeQuotaAttemptRealm = undefined;
          }
        }, "background", { signal, onPreempt: () => preempted.abort() });
        if (unreturnedPoolIds.length) state.unreturned_pool_ids = unreturnedPoolIds;
        if (trace) trace.outcome = unreturnedPoolIds.length ? "partial" : "succeeded";
        return [];
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        const rawCode = String(failure?.code ?? failure?.message ?? "");
        if (rawCode.toLowerCase() === "process_stop_unconfirmed") {
          if (trace) { trace.outcome = "failed"; trace.reason = "process_stop_unconfirmed"; }
          throw error;
        }
        if (signal.aborted) {
          if (trace) {
            const cancelled = signal.reason?.name === "AbortError";
            trace.outcome = cancelled ? "cancelled" : "failed";
            trace.reason = cancelled ? "refresh_cancelled" : "quota_refresh_timeout";
          }
          signal.throwIfAborted();
        }
        if (preempted.signal.aborted) {
          if (trace) { trace.outcome = "preempted"; trace.reason = "foreground_operation"; }
          state.phase = "queued";
          this.writeQuotaRefreshState(realmId, state);
          continue;
        }

        const retryable = RETRYABLE_QUOTA_REFRESH_ERRORS.has(rawCode);
        const reason = retryable ? rawCode : QUOTA_AUTH_FAILURE.test(rawCode) ? "authentication_required"
          : ["operation_in_progress", "active_account_unavailable", "domain_lock_not_held", "domain_lock_lost",
            "external_change", "identity_unverified", "account_identity_changed"].includes(rawCode)
            ? rawCode : "quota_probe_failed";
        if (trace) { trace.outcome = "failed"; trace.reason = reason; }
        this.saveQuotaRefreshAudit(realmId, state, "quota_refresh_attempt_failed", { attempt, reason });
        // These errors describe the request rather than an individual account's quota.
        if (!state.account_id || ["operation_in_progress", "domain_lock_not_held", "domain_lock_lost"].includes(reason))
          throw new AccountServiceError(reason);
        if (!retryable || failures === QUOTA_REFRESH_BACKOFF_MS.length)
          return [{ account_id: state.account_id, error: reason }];

        state.phase = "retrying";
        this.writeQuotaRefreshState(realmId, state);
      } finally {
        if (trace) trace.finished_at = this.clock.toISOString();
        // Keep a bounded trace even when foreground operations repeatedly interrupt it.
        if (attempts.length > 24) attempts.shift();
      }

      try {
        await wait(QUOTA_REFRESH_BACKOFF_MS[failures++]!, undefined, { signal });
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    }
  }

  private async observeActiveQuota(realmId: string, state: QuotaRefreshState, trace: QuotaRefreshAttempt, signal: AbortSignal) {
    let release: (() => Promise<void>) | undefined;
    try {
      signal.throwIfAborted();
      this.cleanStalePendingOperationLocked(realmId);
      if (!this.authHost.isDomainLockHeld(realmId)) {
        const lock = await this.authHost.acquireDomainLock(realmId);
        if (!lock.acquired) throw new AccountServiceError("domain_lock_not_held");
        release = lock.release;
      }
      signal.throwIfAborted();
      if (!this.reconcileProbeExit(realmId)) throw new AccountServiceError("process_stop_unconfirmed");
      if (this.repository.getRealm(realmId)?.pending_operation_id)
        throw new AccountServiceError("operation_in_progress");
      await this.syncActiveAccountFromHostLocked(realmId, signal);
      signal.throwIfAborted();
      const realm = this.repository.getRealm(realmId);
      const activeId = realm?.active_account_id;
      const acc = activeId ? this.repository.getAccount(realmId, activeId) : undefined;
      if (!realm || !acc) throw new AccountServiceError("active_account_unavailable");
      if (realm.pending_operation_id) throw new AccountServiceError("operation_in_progress");
      if (state.account_id && (acc.id !== state.account_id || realm.auth_epoch !== state.auth_epoch))
        throw new AccountServiceError("account_identity_changed");
      state.account_id = acc.id;
      state.auth_epoch = realm.auth_epoch;
      state.pending_account_ids = [acc.id];
      this.writeQuotaRefreshState(realmId, state);
      if (acc.state === "reauth_required" && acc.auth.last_local_auth_failure_revision === acc.credential_revision)
        throw new AccountServiceError("authentication_required");

      let observation: AccountProbeResult;
      try {
        observation = await this.probeAccountUsage(realmId, acc, QUOTA_QUERY_TIMEOUT_MS, signal, undefined, {
          startupTimeoutMs: QUOTA_STARTUP_TIMEOUT_MS,
          onProgress: phase => {
            if (phase === "started") {
              trace.process_started_at = this.clock.toISOString();
              if (!signal.aborted) {
                state.phase = "querying";
                this.writeQuotaRefreshState(realmId, state);
              }
            } else if (phase === "exited") trace.process_exited_at = this.clock.toISOString();
            else trace.result_received_at = this.clock.toISOString();
          },
        });
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        if (!signal.aborted && QUOTA_AUTH_FAILURE.test(failure?.code ?? failure?.message ?? "")) {
          const current = this.repository.getRealm(realmId);
          const latest = this.repository.getAccount(realmId, acc.id);
          if (current?.active_account_id === acc.id && current.auth_epoch === state.auth_epoch &&
              !current.pending_operation_id && latest?.revision === acc.revision && latest.state !== "disabled") {
            this.repository.saveAccount({ ...latest, revision: latest.revision + 1, state: "reauth_required",
              auth: { ...latest.auth, last_auth_error: "authentication_required",
                last_local_auth_failure_revision: latest.credential_revision } });
          }
        }
        throw error;
      }
      signal.throwIfAborted();
      const pools = observation.pools.filter(pool => isQuotaPoolVerified(observation, pool));
      if (!pools.length) throw new AccountServiceError("quota_response_unverified");
      const returned = new Set(pools.map(pool => pool.pool_id));
      const unreturnedPoolIds = this.repository.listQuotaSnapshots(realmId, acc.id)
        .filter(snapshot => snapshot.capability_verified && AGY_MODEL_POOL_IDS.includes(snapshot.pool_id) &&
          !isArgonQuotaPool(snapshot.pool_id) && !returned.has(snapshot.pool_id))
        .map(snapshot => snapshot.pool_id);

      const captured = await this.captureUsageCredential(realmId, acc);
      signal.throwIfAborted();
      const current = this.repository.getRealm(realmId);
      if (current?.active_account_id !== acc.id || current.auth_epoch !== state.auth_epoch || current.pending_operation_id)
        throw new AccountServiceError("account_identity_changed");
      if (!this.authHost.isDomainLockHeld(realmId)) throw new AccountServiceError("domain_lock_lost");
      const observedAt = this.clock.toISOString();
      this.repository.transaction(() => {
        this.saveCapture(realmId, acc.id, captured);
        const latest = this.repository.getAccount(realmId, acc.id)!;
        for (const pool of pools) {
          this.repository.saveQuotaSnapshot({
            id: randomUUID(), realm_id: realmId, account_id: acc.id, auth_epoch: current.auth_epoch,
            pool_id: pool.pool_id, model_ids: pool.model_ids, plan_tier: observation.plan_tier,
            source: "official_cli_usage", cli_version: observation.cli_version, parser_revision: 1,
            executable_fingerprint: observation.executable_fingerprint, capability_verified: true,
            observed_at: observedAt, windows: pool.windows,
          });
        }
        const observedState = !unreturnedPoolIds.length && pools.every(pool => pool.windows.some(window => window.remaining_fraction === 0))
          ? "waiting_quota" : "ready";
        if (latest.state === "disabled") latest.state_before_disabled = observedState;
        else latest.state = observedState;
        latest.enrollment_completed_at ??= observedAt;
        latest.auth.last_authenticated_request_at = observedAt;
        latest.auth.quota_verification_pending = undefined;
        latest.auth.last_auth_error = undefined;
        latest.auth.last_local_auth_failure_revision = undefined;
        this.repository.saveAccount(latest);
        current.active_secret_ref = captured.secret_ref;
        if (["idle", "blocked"].includes(current.phase) && current.last_error === "external_change") {
          current.phase = "idle";
          current.last_error = undefined;
        } else if (current.phase === "idle" && current.last_error === "auth_host_capability_unavailable") {
          current.last_error = undefined;
        }
        current.revision++;
        this.repository.saveRealm(current);
      });
      return unreturnedPoolIds;
    } catch (error) {
      if (this.retainUnconfirmedProbe(realmId, error, release)) release = undefined;
      throw error;
    } finally {
      await release?.().catch(() => {});
    }
  }

  getCapabilitySnapshot(): any {
    if (this.capabilitySnapshot) return this.capabilitySnapshot;
    return {
      host_platform: process.platform,
      host_version: "unverified",
      dpapi_available: false,
      cred_manager_available: false,
      named_mutex_available: false,
      capabilities: {
        identity: { status: "unverified", reason: "未执行能力核验" },
        dual_quota: { status: "unverified", reason: "未执行能力核验" },
        interactive_login: { status: "unverified", reason: "未执行能力核验" },
        model_access: { status: "unverified", reason: "未执行能力核验" },
      },
      supported: false,
      reason: "能力快照未就绪",
    };
  }

  setCapabilitySnapshot(snapshot: any): void {
    this.capabilitySnapshot = snapshot;
  }

  async setAutomation(input: ServiceControlRequest & { enabled: boolean }): Promise<{
    enabled: boolean;
    service_state: string;
    revision: number;
  }> {
    const key = `automation:${input.realmId}:${input.requestId}`;
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const replay = this.repository.getRecord<{
      digest: string;
      result: { enabled: boolean; service_state: string; revision: number };
    }>("agy_request", key);
    if (replay) {
      if (replay.digest !== digest) throw new AccountServiceError("request_id_conflict");
      return replay.result;
    }
    // Stop can cancel a credential job before waiting for its queue slot.
    // Replayed or stale requests must not cancel a newer operation.
    const settings = this.initializeSettings(input.realmId);
    if (input.expectedRevision !== undefined && input.expectedRevision !== settings.revision)
      throw new AccountServiceError("settings_revision_conflict");
    const currentRealm = this.repository.getRealm(input.realmId);
    const pendingOperation = currentRealm?.pending_operation_id ? this.repository.getOperation(currentRealm.pending_operation_id) : undefined;
    if (input.enabled && (currentRealm?.service_state === "stopping" || (pendingOperation && !pendingOperation.completed_at)))
      throw new AccountServiceError("operation_in_progress");
    if (!input.enabled &&
        (input.expectedRevision === undefined || input.expectedRevision === settings.revision)) {
      this.activeAbort?.abort();
    }
    return this.coordinator.enqueue(async () => {
      if (this.closing) throw new AccountServiceError("account_service_closing");
      const previous = this.repository.getRecord<{
        digest: string;
        result: { enabled: boolean; service_state: string; revision: number };
      }>("agy_request", key);
      if (previous) {
        if (previous.digest !== digest) throw new AccountServiceError("request_id_conflict");
        return previous.result;
      }
      const before = this.initializeSettings(input.realmId);
      if (input.expectedRevision !== undefined && input.expectedRevision !== before.revision)
        throw new AccountServiceError("settings_revision_conflict");
      this.cleanStalePendingOperationLocked(input.realmId);
      const realm = this.repository.getRealm(input.realmId);
      if (input.enabled && (realm?.service_state === "stopping" || realm?.pending_operation_id))
        throw new AccountServiceError("operation_in_progress");

      this.automationRealms.add(input.realmId);
      try {
        if (input.enabled) {
          await this.startOwned({ ...input, expectedRevision: before.revision });
        } else {
          await this.stopOwned({ ...input, expectedControlGeneration: realm?.control_generation });
        }
        // Do not change the setting before start succeeds. This avoids a
        // rollback revision that permanently invalidates the original request.
        return this.repository.transaction(() => {
          const current = this.initializeSettings(input.realmId);
          if (current.revision !== before.revision)
            throw new AccountServiceError("settings_revision_conflict");
          const updated = AgyAccountSettingsSchema.parse({
            ...current,
            workflow_auto_switch: input.enabled,
            revision: current.revision + 1,
            updated_at: this.clock.toISOString(),
          });
          this.repository.saveSettings(updated);
          const actual = this.repository.getRealm(input.realmId);
          const result = {
            enabled: Boolean(actual?.desired_enabled && updated.workflow_auto_switch),
            service_state: actual?.service_state ?? "stopped",
            revision: updated.revision,
          };
          this.repository.putRecord("agy_request", key, input.realmId, { digest, result });
          return result;
        });
      } finally {
        this.automationRealms.delete(input.realmId);
      }
    });
  }

  // 模块启动
  async start(input: ServiceControlRequest): Promise<OperationReceipt> {
    return this.coordinator.enqueue(async () => {
      const previous = this.controlReceipt(input, "start");
      if (previous) return previous;
      const receipt = await this.startOwned(input);
      return this.recordControl(input, "start", receipt, "completed");
    });
  }

  private async startOwned(
    input: ServiceControlRequest,
  ): Promise<OperationReceipt> {
    if (this.closing) throw new AccountServiceError("account_service_closing");
    const settings = this.initializeSettings(input.realmId);
    if (
      input.expectedRevision !== undefined &&
      settings.revision !== input.expectedRevision
    )
      throw new AccountServiceError("settings_revision_conflict");
    let realm = this.repository.getRealm(input.realmId);
    if (!realm) {
      realm = {
        realm_id: input.realmId,
        owner: "devflow",
        active_account_id: null,
        auth_epoch: 0,
        phase: "idle",
        revision: 1,
        service_state: "stopped",
        desired_enabled: false,
        control_generation: 0,
      };
      this.repository.saveRealm(realm);
    }

    if (
      realm.service_state === "running" &&
      this.authHost.isDomainLockHeld(input.realmId) &&
      !(realm.phase === "blocked" && realm.last_error === "domain_lock_lost" && !realm.pending_operation_id)
    ) {
      this.ownedRealms.add(input.realmId);
      return {
        operation_id: `op_start_${input.requestId}`,
        revision: realm.revision,
        phase: realm.phase,
      };
    }

    const capability = await this.authHost.capabilities();
    if (
      !capability.supported ||
      !credentialCapabilitiesReady(capability) ||
      capability.version !== "3.0.0-node"
    ) {
      realm.service_state = "blocked";
      realm.last_error = "auth_host_capability_unavailable";
      this.repository.saveRealm(realm);
      throw new AccountServiceError("auth_host_capability_unavailable");
    }
    await this.processHost.listManagedProcesses(input.realmId);

    // A retained one-shot lease is already ours and must not be reacquired.
    if (!this.authHost.isDomainLockHeld(input.realmId)) {
      const lockRes = await this.authHost.acquireDomainLock(input.realmId);
      if (!lockRes.acquired) {
        realm.service_state = "blocked";
        realm.last_error = "domain_owned_elsewhere";
        this.repository.saveRealm(realm);
        throw new AccountServiceError("domain_owned_elsewhere");
      }
      this.domainLockRelease = lockRes.release;
    }
    this.ownedRealms.add(input.realmId);

    // 2. 回读本地活动项并智能对齐
    const previousAccountId = realm.active_account_id;
    const inspection = await this.authHost.inspectActive(input.realmId);
    let matchedAccount: AgyAccount | undefined;
    for (const account of this.repository.listAccounts(input.realmId)) {
      if (inspection.auth?.email && inspection.auth.email.trim().toLowerCase() !== account.identity.email.trim().toLowerCase()) continue;
      if (await this.authHost.compareActive(input.realmId, account.secret_ref)) { matchedAccount = account; break; }
    }
    if (matchedAccount) {
      if (realm.active_account_id !== matchedAccount.id) {
        realm.active_account_id = matchedAccount.id;
        realm.active_secret_ref = matchedAccount.secret_ref;
        realm.auth_epoch++;
      }
    } else if (!inspection.exists) {
      realm.active_account_id = null;
      realm.active_secret_ref = undefined;
    }

    // A recovered OS lease does not clear the durable blocker by itself.
    // Resume only after rereading the same account, without an unfinished switch.
    if (realm.phase === "blocked" && realm.last_error === "domain_lock_lost" &&
        !realm.pending_operation_id && matchedAccount?.id === previousAccountId) {
      if (!this.authHost.isDomainLockHeld(input.realmId))
        throw new AccountServiceError("domain_lock_lost");
      realm.phase = "idle";
      realm.last_error = undefined;
    }

    const resumeIntent = realm.desired_enabled;
    realm.service_state = "running";
    realm.desired_enabled = true;
    if (realm.phase === "stopped" && !realm.pending_operation_id) realm.phase = "idle";
    if (!resumeIntent) realm.control_generation += 1;
    realm.revision += 1;
    this.repository.saveRealm(realm);

    return {
      operation_id: `op_start_${input.requestId}`,
      revision: realm.revision,
      phase: realm.phase,
    };
  }

  // 模块停止
  async stop(input: ServiceControlRequest): Promise<OperationReceipt> {
    if (this.automationRealms.has(input.realmId))
      return this.coordinator.enqueue(() => this.stop(input));
    const previous = this.controlReceipt(input, "stop");
    if (previous) return previous;
    const receipt = await this.stopOwned(input);
    return this.recordControl(
      input,
      "stop",
      receipt,
      receipt.phase === "stopping" ? "stopping" : "completed",
    );
  }

  private controlReceipt(
    input: ServiceControlRequest,
    kind: "start" | "stop",
  ): OperationReceipt | undefined {
    const op = this.repository.getOperation(`op_${kind}_${input.requestId}`);
    if (!op) return undefined;
    if (
      op.realm_id !== input.realmId ||
      op.request_digest !==
        createHash("sha256").update(JSON.stringify(input)).digest("hex")
    )
      throw new AccountServiceError("request_id_conflict");
    return {
      operation_id: op.operation_id,
      revision: op.revision,
      phase: op.phase,
    };
  }

  private recordControl(
    input: ServiceControlRequest,
    kind: "start" | "stop",
    receipt: OperationReceipt,
    phase: string,
  ): OperationReceipt {
    const op = AgyAccountOperationSchema.parse({
      operation_id: receipt.operation_id,
      realm_id: input.realmId,
      revision: 1,
      kind,
      trigger: "manual_auto",
      selection: { mode: "auto" },
      request_id: input.requestId,
      request_digest: createHash("sha256")
        .update(JSON.stringify(input))
        .digest("hex"),
      phase,
      created_at: this.clock.toISOString(),
      completed_at:
        phase === "completed" ? this.clock.toISOString() : undefined,
    });
    this.repository.saveOperation(op);
    return {
      operation_id: op.operation_id,
      revision: op.revision,
      phase: op.phase,
    };
  }

  private async stopOwned(
    input: ServiceControlRequest,
  ): Promise<OperationReceipt> {
    const realm = this.repository.getRealm(input.realmId);
    if (!realm) {
      return {
        operation_id: `op_stop_${input.requestId}`,
        revision: 1,
        phase: "idle",
      };
    }

    if (
      input.expectedControlGeneration !== undefined &&
      realm.control_generation !== input.expectedControlGeneration
    )
      throw new AccountServiceError("control_generation_conflict");
    this.quotaRefreshes.get(input.realmId)?.abort.abort();
    realm.service_state = "stopping";
    realm.desired_enabled = false;
    realm.control_generation++;
    realm.revision += 1;
    this.repository.saveRealm(realm);

    // 释放域等待并废止旧 waiting/deferred demand (R04)
    this.repository.clearDomainWait(input.realmId);
    const pendingDemands = this.repository.listDemands(input.realmId).filter(
      (d) => d.status === "waiting" || d.status === "deferred" || d.status === "selected",
    );
    for (const d of pendingDemands) {
      this.cancelWaitingDemand(input.realmId, d, "service_stopped");
    }

    this.activeAbort?.abort();
    if (realm.pending_operation_id) {
      const operation = this.repository.getOperation(
        realm.pending_operation_id,
      );
      if (operation) {
        operation.cancel_requested = true;
        operation.revision++;
        this.repository.saveOperation(operation);
        this.discardOperationWait(operation);
      }
    }
    if (
      this.coordinator.isBusy() ||
      realm.pending_operation_id ||
      this.repository
        .listPermits(input.realmId)
        .some((p) => p.status !== "released") ||
      (await this.processHost.listManagedProcesses(input.realmId)).length
    ) {
      return {
        operation_id: `op_stop_${input.requestId}`,
        revision: realm.revision,
        phase: "stopping",
      };
    }
    // No identity user remains: release the OS lease last.
    if (this.domainLockRelease) {
      await this.domainLockRelease();
      this.domainLockRelease = undefined;
    }

    realm.service_state = "stopped";
    realm.revision += 1;
    this.repository.saveRealm(realm);
    this.ownedRealms.delete(input.realmId);

    return {
      operation_id: `op_stop_${input.requestId}`,
      revision: realm.revision,
      phase: realm.phase,
    };
  }

  // 获取执行许可
  async withCategoryVerification<T>(
    realmId: string,
    modelId: string,
    verify: (lifecycle: ModelProbeLifecycle) => Promise<T>,
  ): Promise<T> {
    const category = getAgyModelCategory(modelId);
    if (this.closing) throw new AccountServiceError("account_service_closing");
    if (category === "unknown") throw new AccountServiceError("agy_model_unknown", 409, `无法确认模型 ${modelId} 的类别，禁止核验`);
    const permitId = `category_probe_${randomUUID()}`;
    const managed = this.isManaged(realmId);
    const initialEpoch = this.repository.getRealm(realmId)?.auth_epoch ?? 0;
    this.repository.transaction(() => {
      const realm = this.isManaged(realmId) ? this.repository.getRealm(realmId) : undefined;
      this.repository.savePermit({
        permit_id: permitId, realm_id: realmId, account_id: realm?.active_account_id ?? "unmanaged",
        auth_epoch: Math.max(1, realm?.auth_epoch ?? 1), consumer_id: permitId, usage_kind: "probe",
        status: "issued", issued_at: this.clock.toISOString(), required_pool_ids: [], allowed_account_ids: null,
        model_id: modelId, model_category: category,
      });
    });
    let started = false;
    const stopped = () => {
      const permit = this.repository.getPermit(permitId);
      if (permit && permit.status !== "released") this.repository.savePermit({
        ...permit, status: "released", released_at: this.clock.toISOString(),
      });
    };
    try {
      const lifecycle: ModelProbeLifecycle = {
        binding: (() => {
          const permit = this.repository.getPermit(permitId)!;
          return { realm_id: realmId, account_id: permit.account_id, auth_epoch: permit.auth_epoch, permit_id: permitId };
        })(),
        started: pid => {
          started = true;
          const permit = this.repository.getPermit(permitId);
          if (!permit || permit.status === "released") throw new AccountServiceError("permit_stale");
          this.repository.savePermit({ ...permit, status: "started", process_id: pid });
        },
        stopped,
      };
      if (managed) return await verify(lifecycle); // Managed identity verification owns the same queue.
      return await this.coordinator.enqueue(async () => {
        const realm = this.repository.getRealm(realmId);
        if (this.isManaged(realmId) || realm?.pending_operation_id || (realm?.auth_epoch ?? 0) !== initialEpoch)
          throw new AccountServiceError("model_verification_account_changed");
        return verify(lifecycle);
      });
    } finally {
      // Cancellation before launch is safe. Once started, only the real exit
      // callback releases occupancy, even when timeout settlement happens first.
      if (!started) stopped();
    }
  }

  // Keep a model probe in the same account queue as credential switches. The
  // caller supplies the exact frozen invocation and owns its timeout/cancel.
  async withModelVerification<T>(
    input: { realm_id: string; account_id: string; auth_epoch?: number; model_id?: string; category_permit_id?: string },
    verify: () => Promise<T>,
  ): Promise<T> {
    return this.coordinator.enqueue(async () => {
      const assertCurrent = () => {
        const realm = this.repository.getRealm(input.realm_id);
        if (realm?.pending_operation_id)
          throw new AccountServiceError("model_verification_account_switching");
        if (realm && (realm.active_account_id !== input.account_id ||
            (input.auth_epoch !== undefined && realm.auth_epoch !== input.auth_epoch)))
          throw new AccountServiceError("model_verification_account_changed");
        if (
          this.closing || !realm || !realm.desired_enabled ||
          realm.service_state !== "running" ||
          (realm.phase !== "idle" && !(realm.phase === "blocked" && realm.last_error === "external_owner")) ||
          !realm.active_secret_ref || !this.authHost.isDomainLockHeld(input.realm_id)
        ) throw new AccountServiceError("model_verification_environment_unavailable");
        return realm;
      };
      let before = assertCurrent();

      if (input.model_id) {
        const category = getAgyModelCategory(input.model_id);
        if (category === "unknown") {
          throw new AccountServiceError("agy_model_unknown", 409, `无法确认模型 ${input.model_id} 的类别，禁止核验`);
        }
      }

      const assertCredential = async () => {
        await this.processHost.listManagedProcesses(input.realm_id);
        // This probe never installs credentials. An external CLI may use the
        // same account; compare its credential identity before and after the
        // probe instead of treating mere process presence as an account change.
        if (!(await this.authHost.compareActive(input.realm_id, before.active_secret_ref!))) {
          // A successful CLI request can refresh tokens for the SAME account.
          // Establish its real identity before capturing; never accept a changed
          // principal or label a changed credential as a successful model probe.
          const account = this.repository.getAccount(input.realm_id, input.account_id);
          // Current AGY /usage prints quotas only. The managed credential host
          // already exposes safe identity metadata without exposing tokens.
          const readIdentity = async () => {
            const inspected = await this.authHost.inspectActive(input.realm_id);
            return inspected.exists && inspected.auth?.email
              ? inspected.auth
              : this.probe.probeIdentity();
          };
          const identity = await readIdentity();
          if (!account || !identity.email ||
              identity.email.trim().toLowerCase() !== account.identity.email.trim().toLowerCase() ||
              (account.identity.subject && identity.subject && account.identity.subject !== identity.subject))
            throw new AccountServiceError("external_change");
          assertCurrent();
          const captured = await this.authHost.captureActive(input.realm_id, account.id);
          const afterIdentity = await readIdentity();
          if (afterIdentity.email?.trim().toLowerCase() !== identity.email.trim().toLowerCase() ||
              (identity.subject && afterIdentity.subject && afterIdentity.subject !== identity.subject) ||
              !(await this.authHost.compareActive(input.realm_id, captured.secret_ref)))
            throw new AccountServiceError("external_change");
          const current = assertCurrent();
          if (current.auth_epoch !== before.auth_epoch || current.active_secret_ref !== before.active_secret_ref)
            throw new AccountServiceError("model_verification_account_changed");
          this.saveCapture(input.realm_id, account.id, captured);
          before = { ...current, active_secret_ref: captured.secret_ref, revision: current.revision + 1 };
          this.repository.saveRealm(before);
        }
        const current = assertCurrent();
        if (current.auth_epoch !== before.auth_epoch || current.active_secret_ref !== before.active_secret_ref)
          throw new AccountServiceError("model_verification_account_changed");
      };

      const category = input.model_id ? getAgyModelCategory(input.model_id) : undefined;
      if (input.category_permit_id) {
        const permit = this.repository.getPermit(input.category_permit_id);
        if (!permit || permit.realm_id !== input.realm_id || permit.account_id !== input.account_id ||
            permit.auth_epoch !== before.auth_epoch || permit.model_id !== input.model_id ||
            permit.model_category !== category || !["issued", "started"].includes(permit.status))
          throw new AccountServiceError("model_verification_account_changed");
      }
      const verifyPermitId = `verify_${randomUUID()}`;
      if (!input.category_permit_id && category && category !== "unknown") {
        this.repository.savePermit({
          permit_id: verifyPermitId,
          realm_id: input.realm_id,
          account_id: input.account_id,
          auth_epoch: input.auth_epoch ?? 1,
          consumer_id: verifyPermitId,
          usage_kind: "probe",
          status: "started",
          issued_at: this.clock.toISOString(),
          required_pool_ids: [],
          allowed_account_ids: null,
          model_id: input.model_id,
          model_category: category,
        });
      }
      try {
        await assertCredential();
        const result = await verify();
        await assertCredential();
        return result;
      } finally {
        if (!input.category_permit_id && category && category !== "unknown") {
          const existing = this.repository.getPermit(verifyPermitId);
          if (existing) {
            this.repository.savePermit({
              ...existing,
              status: "released",
              released_at: this.clock.toISOString(),
            });
          }
        }
      }
    });
  }

  async acquireUsagePermit(input: AgyUsageRequest): Promise<UsagePermit> {
    this.rejectQueuedWorkflowSwitch(input.realm_id);
    return this.coordinator.enqueue(() => this.acquireUsagePermitOwned(input));
  }

  private rejectQueuedWorkflowSwitch(realmId: string) {
    const realm = this.repository.getRealm(realmId);
    const operation = realm?.pending_operation_id ? this.repository.getOperation(realm.pending_operation_id) : undefined;
    if (realm?.active_account_id && operation?.kind === "switch" && operation.phase === "queued" &&
        operation.selection.mode === "auto" && operation.trigger.startsWith("workflow") &&
        !operation.cancel_requested && operation.before_auth_epoch === realm.auth_epoch)
      throw new AccountQuotaAdmissionError(realmId, realm.active_account_id, realm.auth_epoch, operation.operation_id);
  }

  /** Verify only the bound active identity. This never activates another account. */
  async verifyActiveQuotaExhausted(input: {
    realm_id: string; account_id: string; auth_epoch: number;
    required_pool_ids: string[]; required_model_ids: string[];
  }): Promise<boolean> {
    const rejected = (reason: string) => {
      this.repository.saveAudit({ audit_id: randomUUID(), realm_id: input.realm_id,
        event_seq: (this.repository.listAudits(input.realm_id, 1)[0]?.event_seq ?? 0) + 1,
        account_id: input.account_id, action: "quota_verification_rejected",
        details: { reason, auth_epoch: input.auth_epoch }, timestamp: this.clock.toISOString() });
      return false;
    };
    // A switch can be awaiting this Run's exit. Never queue behind that switch.
    const initial = this.repository.getRealm(input.realm_id);
    if (initial?.pending_operation_id) return rejected("operation_pending");
    return this.coordinator.enqueue(async () => {
      const realm = this.repository.getRealm(input.realm_id);
      if (!realm || realm.pending_operation_id || realm.phase !== "idle" || realm.service_state !== "running" ||
          realm.active_account_id !== input.account_id || realm.auth_epoch !== input.auth_epoch ||
          !realm.active_secret_ref || !this.authHost.isDomainLockHeld(input.realm_id))
        return rejected("binding_not_current");
      const account = this.repository.getAccount(input.realm_id, input.account_id);
      if (!account) return rejected("account_missing");
      try {
        if (!(await this.activeAccountMatches(input.realm_id, account, realm.active_secret_ref)))
          return rejected("active_identity_changed");
        const observed = await this.probeAccountUsage(input.realm_id, account,
          this.initializeSettings(input.realm_id).probe_timeout_seconds * 1000);
        const current = this.repository.getRealm(input.realm_id);
        if (!observed.capability_verified || !current || current.pending_operation_id ||
            current.auth_epoch !== input.auth_epoch || current.active_account_id !== input.account_id ||
            !this.authHost.isDomainLockHeld(input.realm_id) ||
            !(await this.activeAccountMatches(input.realm_id, account, current.active_secret_ref)))
          return rejected("quota_or_identity_unverified");
        const snapshots = observed.pools.map(pool => ({
          id: randomUUID(), realm_id: input.realm_id, account_id: account.id, auth_epoch: input.auth_epoch,
          pool_id: pool.pool_id, model_ids: pool.model_ids, source: "official_cli_usage" as const,
          cli_version: observed.cli_version, parser_revision: 1, executable_fingerprint: observed.executable_fingerprint,
          capability_verified: isQuotaPoolVerified(observed, pool), observed_at: this.clock.toISOString(), windows: pool.windows,
        }));
        for (const snapshot of snapshots) this.repository.saveQuotaSnapshot(snapshot);
        const capture = await this.captureUsageCredential(input.realm_id, account);
        this.saveCapture(input.realm_id, account.id, capture);
        const capturedRealm = this.repository.getRealm(input.realm_id)!;
        capturedRealm.active_secret_ref = capture.secret_ref;
        capturedRealm.last_capture_at = this.clock.toISOString();
        capturedRealm.revision++;
        this.repository.saveRealm(capturedRealm);
        const exhausted = isOnlyQuotaExhaustion(evaluateAccountForDemand({ account, snapshots,
          policy: {
            required_pool_ids: input.required_pool_ids,
            required_model_ids: input.required_model_ids,
            ...(this.cachedExecutableFingerprint
              ? { current_executable_fingerprint: this.cachedExecutableFingerprint }
              : {}),
          },
          evaluationTime: this.clock.now() }));
        return exhausted || rejected("quota_not_exhausted");
      } catch (error) {
        const code = error instanceof AccountServiceError ? error.code :
          error instanceof Error && ["probe_identity_busy", "official_usage_probe_failed"].includes(error.message)
            ? error.message : "quota_probe_failed";
        return rejected(code);
      }
    });
  }

  private async acquireUsagePermitOwned(
    input: AgyUsageRequest,
  ): Promise<UsagePermit> {
    if (this.closing) throw new AccountServiceError("account_service_closing");
    this.rejectQueuedWorkflowSwitch(input.realm_id);
    await this.processHost.listManagedProcesses(input.realm_id);
    this.reconciler.reconcileExternalOwnerBlock(input.realm_id);
    this.rejectQueuedWorkflowSwitch(input.realm_id);

    const targetModelId = input.required_model_ids?.[0] || input.model_id;
    let requestedCategory = getAgyModelCategory(targetModelId);

    if (input.usage_kind === "execution") {
      if (requestedCategory === "unknown" && targetModelId) {
        const snapshots = this.repository.listQuotaSnapshots(input.realm_id);
        const mappedSnapshot = snapshots.find(
          (s) =>
            s.model_ids?.includes(targetModelId) ||
            (input.required_pool_ids && input.required_pool_ids.includes(s.pool_id)),
        );
        if (mappedSnapshot) {
          const poolLower = mappedSnapshot.pool_id.toLowerCase();
          if (poolLower.includes("gemini")) {
            requestedCategory = "gemini";
          } else if (poolLower.includes("claude") || poolLower.includes("gpt")) {
            requestedCategory = "other";
          }
        } else {
          throw new AccountServiceError(
            "agy_model_unknown",
            409,
            `目标模型 ${targetModelId} 无法确认模型类别，禁止启动`,
          );
        }
      } else if (requestedCategory === "unknown" && !targetModelId) {
        throw new AccountServiceError(
          "agy_model_unknown",
          409,
          `未指定目标模型且无法确认模型类别，禁止启动`,
        );
      }

    }
    let realm = this.repository.getRealm(input.realm_id);
    if (
      !realm ||
      realm.service_state !== "running" ||
      realm.phase !== "idle" ||
      realm.pending_operation_id ||
      !this.authHost.isDomainLockHeld(input.realm_id)
    ) {
      throw new Error(`Account realm ${input.realm_id} is not running`);
    }

    if (
      !realm.active_account_id ||
      !realm.active_secret_ref ||
      !(await this.authHost.compareActive(input.realm_id, realm.active_secret_ref))
    ) {
      const inspection = await this.authHost.inspectActive(input.realm_id).catch(() => null);
      if (inspection?.exists) {
        await this.syncActiveAccountFromHostLocked(input.realm_id);
        realm = this.repository.getRealm(input.realm_id)!;
      }
    }

    if (!realm.active_account_id) {
      throw new Error(
        `No active AGY account selected for realm ${input.realm_id}`,
      );
    }
    let activeAccount = this.repository.getAccount(
      input.realm_id,
      realm.active_account_id,
    );
    if (!activeAccount) {
      throw new AccountServiceError("active_account_unavailable");
    }

    const poolsToEvaluate =
      input.required_pool_ids && input.required_pool_ids.length > 0
        ? input.required_pool_ids
        : ["global"];
    const currentExecutableFingerprint = await this.resolveExecutableFingerprint();
    if (input.required_model_ids?.length && this.probe.probeModels) {
      const modelsFresh = isAccountModelsFresh(activeAccount, this.clock.now(), {
        required_model_ids: input.required_model_ids,
        current_executable_fingerprint: currentExecutableFingerprint,
      });
      if (!modelsFresh) {
        try {
          const settings = this.initializeSettings(input.realm_id);
          const refreshedModels = await this.probe.probeModels({
            account_id: activeAccount.id,
            credential_revision: activeAccount.credential_revision,
            timeoutMs: settings.probe_timeout_seconds * 1000,
          });
          if (refreshedModels.executable_fingerprint) {
            this.cachedExecutableFingerprint = refreshedModels.executable_fingerprint;
          }
          const observedRealm = this.repository.getRealm(input.realm_id);
          if (
            observedRealm &&
            !observedRealm.pending_operation_id &&
            observedRealm.active_account_id === activeAccount.id &&
            observedRealm.auth_epoch === realm.auth_epoch
          ) {
            const expectedEmail = activeAccount.identity.email.trim().toLowerCase();
            const activeHost = await this.authHost.inspectActive(input.realm_id);
            const observedEmail = activeHost.auth?.email?.trim().toLowerCase();
            if (!activeHost.exists || (observedEmail && observedEmail !== expectedEmail)) {
              throw new AccountServiceError("external_change");
            }
            if (
              activeAccount.identity.subject &&
              activeHost.auth?.subject &&
              activeHost.auth.subject !== activeAccount.identity.subject
            ) {
              throw new AccountServiceError("external_change");
            }
            // 同账号凭据接续：复用 captureUsageCredential + saveCapture，同步账号、realm 与局部变量后再写入目录修订
            const capture = await this.captureUsageCredential(input.realm_id, activeAccount);
            this.saveCapture(input.realm_id, activeAccount.id, capture);
            const updatedRealm = this.repository.getRealm(input.realm_id);
            if (updatedRealm) {
              updatedRealm.active_secret_ref = capture.secret_ref;
              updatedRealm.last_capture_at = this.clock.toISOString();
              updatedRealm.revision++;
              this.repository.saveRealm(updatedRealm);
              realm = updatedRealm;
            }
            const latestAccount = this.repository.getAccount(input.realm_id, activeAccount.id);
            if (latestAccount) {
              const storedModels = {
                ...refreshedModels,
                credential_revision: latestAccount.credential_revision,
              };
              this.repository.saveAccount({
                ...latestAccount,
                models: storedModels,
                revision: latestAccount.revision + 1,
              });
              activeAccount = this.repository.getAccount(input.realm_id, activeAccount.id)!;
            }
          }
        } catch (err: any) {
          if (
            err?.code === "PROCESS_STOP_UNCONFIRMED" ||
            err?.name === "ProcessStopUnconfirmedError" ||
            (err instanceof AccountServiceError &&
              ["external_change", "identity_unverified", "credential_revision_stale", "active_account_unavailable", "permit_admission_changed"].includes(err.code)) ||
            err?.code === "external_change" ||
            err?.message === "external_change"
          ) {
            throw err;
          }
        }
      }
    }
    let evalOutput = evaluateAccountForDemand({
      account: activeAccount,
      snapshots: this.repository.listQuotaSnapshots(input.realm_id),
      policy: {
        required_pool_ids: poolsToEvaluate,
        required_model_ids: input.required_model_ids,
        ...(currentExecutableFingerprint
          ? { current_executable_fingerprint: currentExecutableFingerprint }
          : {}),
        allowed_account_ids: input.allowed_account_ids,
        reset_clock_skew_seconds: this.initializeSettings(input.realm_id).reset_clock_skew_seconds,
      },
      evaluationTime: this.clock.now(),
    });

    // Q01/R05 修复：区分 candidate 与 permit。核对返回身份及凭据上下文，再保存快照
    if (!evalOutput.eligible_for_permit && evalOutput.eligible_for_candidate) {
      try {
        const fresh = await this.probeAccountUsage(input.realm_id, activeAccount,
          this.initializeSettings(input.realm_id).probe_timeout_seconds * 1000);
        const expectedEmail = activeAccount.identity.email.trim().toLowerCase();
        const observedEmail = fresh.email ?? expectedEmail;
        const observedRealm = this.repository.getRealm(input.realm_id);
        if (
          fresh.capability_verified &&
          observedEmail?.trim().toLowerCase() === expectedEmail &&
          observedRealm?.auth_epoch === realm.auth_epoch &&
          observedRealm?.active_account_id === activeAccount.id
        ) {
          // 同账号真实刷新：捕获最新凭据引用，更新账号与 realm，避免后置 compareActive 误判 external_change (R05)
          const capture = await this.captureUsageCredential(input.realm_id, activeAccount);
          this.saveCapture(input.realm_id, activeAccount.id, capture);
          const currentRealm = this.repository.getRealm(input.realm_id);
          if (currentRealm) {
            currentRealm.active_secret_ref = capture.secret_ref;
            currentRealm.last_capture_at = this.clock.toISOString();
            currentRealm.revision++;
            this.repository.saveRealm(currentRealm);
            realm = currentRealm;
          }
          activeAccount = this.repository.getAccount(input.realm_id, activeAccount.id)!;

          this.repository.retainQuotaPools(input.realm_id, activeAccount.id, fresh.pools.map((pool) => pool.pool_id));
          for (const p of fresh.pools) {
            this.repository.saveQuotaSnapshot({
              id: randomUUID(),
              realm_id: input.realm_id,
              account_id: activeAccount.id,
              auth_epoch: realm.auth_epoch,
              pool_id: p.pool_id,
              model_ids: p.model_ids,
              source: "official_cli_usage",
              cli_version: fresh.cli_version,
              parser_revision: 1,
              executable_fingerprint: fresh.executable_fingerprint,
              capability_verified: isQuotaPoolVerified(fresh, p),
              observed_at: this.clock.toISOString(),
              windows: p.windows,
            });
          }
        }
      } catch (err: any) {
        if (err?.code === "PROCESS_STOP_UNCONFIRMED" || err?.name === "ProcessStopUnconfirmedError") {
          throw err;
        }
      }
      evalOutput = evaluateAccountForDemand({
        account: activeAccount,
        snapshots: this.repository.listQuotaSnapshots(input.realm_id),
        policy: {
          required_pool_ids: poolsToEvaluate,
          required_model_ids: input.required_model_ids,
          ...(currentExecutableFingerprint
            ? { current_executable_fingerprint: currentExecutableFingerprint }
            : {}),
          allowed_account_ids: input.allowed_account_ids,
          reset_clock_skew_seconds: this.initializeSettings(input.realm_id).reset_clock_skew_seconds,
        },
        evaluationTime: this.clock.now(),
      });
    }

    if (!evalOutput.eligible_for_permit) {
      if ((isOnlyQuotaExhaustion(evalOutput) || this.repository.getQuotaTrigger(input.realm_id, activeAccount.id, realm.auth_epoch, poolsToEvaluate)) && realm.active_secret_ref &&
          await this.authHost.compareActive(input.realm_id, realm.active_secret_ref)) {
        const current = this.repository.getRealm(input.realm_id);
        if (current?.active_account_id === activeAccount.id && current.auth_epoch === realm.auth_epoch &&
            !current.pending_operation_id && current.phase === "idle")
          throw new AccountQuotaAdmissionError(input.realm_id, activeAccount.id, realm.auth_epoch);
      }
      this.rejectQueuedWorkflowSwitch(input.realm_id);
      throw new AccountServiceError("active_account_unavailable");
    }
    if (
      !realm.active_secret_ref ||
      !(await this.authHost.compareActive(
        input.realm_id,
        realm.active_secret_ref,
      ))
    )
      throw new AccountServiceError("external_change");
    for (const modelId of input.required_model_ids ?? []) {
      try {
        if (!(await this.probe.probeModelAccess(modelId, {
          force: input.force_model_probe,
          account_id: activeAccount.id,
          credential_revision: activeAccount.credential_revision,
          model_id: modelId,
          timeoutMs:
            this.initializeSettings(input.realm_id).probe_timeout_seconds *
            1000,
        }))) throw new AccountServiceError("target_model_unavailable");
      } catch (error) {
        const quota = error as { code?: string; account_id?: string; model_id?: string };
        if (quota?.code !== "agy_model_quota_exhausted" || quota.account_id !== activeAccount.id || quota.model_id !== modelId)
          throw error;
        this.rejectQueuedWorkflowSwitch(input.realm_id);
        const current = this.repository.getRealm(input.realm_id);
        if (current?.auth_epoch !== realm.auth_epoch || current.active_account_id !== activeAccount.id ||
            current.service_state !== "running" || current.phase !== "idle" || current.pending_operation_id ||
            !this.authHost.isDomainLockHeld(input.realm_id) ||
            !(await this.activeAccountMatches(input.realm_id, activeAccount, current.active_secret_ref)))
          throw new AccountServiceError("permit_admission_changed");
        throw new AccountQuotaAdmissionError(input.realm_id, activeAccount.id, realm.auth_epoch);
      }
    }
    this.rejectQueuedWorkflowSwitch(input.realm_id);
    const current = this.repository.getRealm(input.realm_id)!;
    if (
      this.closing ||
      current.revision !== realm.revision ||
      current.pending_operation_id ||
      current.service_state !== "running"
    )
      throw new AccountServiceError("permit_admission_changed");

    const permitId = `pmt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const permit: AgyUsagePermit = AgyUsagePermitSchema.parse({
      permit_id: permitId,
      realm_id: input.realm_id,
      account_id: realm.active_account_id,
      auth_epoch: realm.auth_epoch,
      consumer_id: input.consumer_id,
      usage_kind: input.usage_kind,
      status: "issued",
      issued_at: this.clock.toISOString(),
      required_pool_ids: input.required_pool_ids,
      allowed_account_ids: input.allowed_account_ids ?? null,
      policy_revision: input.policy_revision,
      realm_revision: realm.revision,
      model_id: targetModelId,
      model_category: requestedCategory,
    });

    this.repository.savePermit(permit);

    return {
      permit_id: permit.permit_id,
      realm_id: permit.realm_id,
      account_id: permit.account_id,
      auth_epoch: permit.auth_epoch,
      realm_revision: realm.revision,
    };
  }

  markUsageStarted(permitId: string, processId?: number): void {
    if (this.closing) throw new AccountServiceError("account_service_closing");
    this.repository.transaction(() => {
      const permit = this.repository.getPermit(permitId);
      if (!permit || permit.status !== "issued")
        throw new AccountServiceError("permit_not_issued");
      if (permit.permit_id.startsWith("unmanaged_")) {
        permit.status = "started";
        permit.process_id = processId;
        this.repository.savePermit(permit);
        return;
      }
      const realm = this.repository.getRealm(permit.realm_id);
      if (
        !realm ||
        !this.authHost.isDomainLockHeld(permit.realm_id) ||
        realm.service_state !== "running" ||
        realm.phase !== "idle" ||
        realm.pending_operation_id ||
        realm.auth_epoch !== permit.auth_epoch ||
        realm.active_account_id !== permit.account_id
      )
        throw new AccountServiceError("permit_stale");
      permit.status = "started";
      permit.process_id = processId;
      this.repository.savePermit(permit);
      const startedAcc = this.repository.getAccount(permit.realm_id, permit.account_id);
      if (startedAcc) {
        startedAcc.last_used_at = this.clock.toISOString();
        this.repository.saveAccount(startedAcc);
      }
    });
  }

  attachUsageProcess(permitId: string, processId: number): void {
    const permit = this.repository.getPermit(permitId);
    if (!permit || permit.status !== "started")
      throw new AccountServiceError("permit_not_started");
    permit.process_id = processId;
    this.repository.savePermit(permit);
  }

  // 释放执行许可
  async releaseUsagePermit(
    permitId: string,
    outcome: UsageOutcome,
  ): Promise<void> {
    const permit = this.repository.getPermit(permitId);
    if (!permit) return;
    permit.status = "released";
    permit.released_at = this.clock.toISOString();
    this.repository.savePermit(permit);
    if (
      !outcome.success ||
      this.repository
        .listPermits(permit.realm_id)
        .some((p) => p.status !== "released")
    )
      return;
    const atRelease = this.repository.getRealm(permit.realm_id);
    if (
      !atRelease ||
      atRelease.pending_operation_id ||
      atRelease.phase !== "idle"
    )
      return;
    await this.coordinator.enqueue(async () => {
      const realm = this.repository.getRealm(permit.realm_id);
      if (
        !realm ||
        realm.pending_operation_id ||
        realm.phase !== "idle" ||
        realm.auth_epoch !== permit.auth_epoch ||
        !this.authHost.isDomainLockHeld(permit.realm_id)
      )
        return;
      if (
        realm.last_capture_at &&
        this.clock.now() - Date.parse(realm.last_capture_at) < 60_000
      )
        return;
      const account = this.repository.getAccount(
        permit.realm_id,
        permit.account_id,
      );
      if (!account) return;
      const { abort, finish } = this.beginBackgroundProbe(permit.realm_id);
      realm.phase = "capturing";
      realm.revision++;
      this.repository.saveRealm(realm);
      try {
        const observed = await this.probeAccountUsage(
          permit.realm_id,
          account,
          Math.min(10000, this.initializeSettings(permit.realm_id).probe_timeout_seconds * 1000), abort.signal,
        );
        abort.signal.throwIfAborted();
        if (!observed.capability_verified || !observed.pools.length)
          throw new AccountServiceError("quota_capability_unavailable");
        const capture = await this.captureUsageCredential(permit.realm_id, account);
        abort.signal.throwIfAborted();
        this.saveCapture(permit.realm_id, account.id, capture);
        const current = this.repository.getRealm(permit.realm_id)!;
        if (current.auth_epoch !== permit.auth_epoch)
          throw new AccountServiceError("epoch_conflict");
        current.active_secret_ref = capture.secret_ref;
        current.last_capture_at = this.clock.toISOString();
        current.revision++;
        this.repository.saveRealm(current);
        this.repository.retainQuotaPools(permit.realm_id, account.id, observed.pools.map((pool) => pool.pool_id));
        for (const pool of observed.pools)
          this.repository.saveQuotaSnapshot({
            id: randomUUID(),
            realm_id: permit.realm_id,
            account_id: account.id,
            auth_epoch: permit.auth_epoch,
            pool_id: pool.pool_id,
            model_ids: pool.model_ids,
            source: "official_cli_usage",
            cli_version: observed.cli_version,
            parser_revision: 1,
            executable_fingerprint: observed.executable_fingerprint,
            capability_verified: isQuotaPoolVerified(observed, pool),
            observed_at: this.clock.toISOString(),
            windows: pool.windows,
          });
      } catch (error) {
        if (this.retainUnconfirmedProbe(permit.realm_id, error)) return;
        if (abort.signal.aborted && abort.signal.reason?.name === "AbortError") return;
        const current = this.repository.getRealm(permit.realm_id)!;
        current.last_error =
          error instanceof AccountServiceError
            ? error.code
            : "final_snapshot_failed";
        if (current.last_error === "external_change") current.phase = "blocked";
        this.repository.saveRealm(current);
      } finally {
        finish();
        const current = this.repository.getRealm(permit.realm_id)!;
        if (current.phase === "capturing") {
          current.phase = "idle";
          current.revision++;
          this.repository.saveRealm(current);
        }
      }
    });
  }

  // 手动操作
  async requestOperation(
    input: AccountOperationRequest,
  ): Promise<OperationReceipt> {
    if (input.required_pool_ids !== undefined)
      throw new AccountServiceError("client_pool_forbidden", 400);
    const result = await this.acceptOperation(input);
    if (input.kind === "cancel") {
      const op = this.repository.getOperation(result.operation_id);
      if (op) return { operation_id: op.operation_id, revision: op.revision, phase: op.phase };
    }
    if (result.phase === "queued" && this.repository.getRealm(input.realm_id)?.pending_operation_id === result.operation_id) {
      this.quotaRefreshes.get(input.realm_id)?.abort.abort();
      this.backgroundProbeAbort?.abort();
      this.triggerOperationImmediate(result.operation_id);
    }
    return result;
  }

  async requestWorkflowOperation(
    input: WorkflowAccountOperationRequest,
  ): Promise<OperationReceipt> {
    if (
      !input.source_event_key ||
      !input.required_pool_ids?.length ||
      input.expected_epoch === undefined ||
      !this.consumers.length
    )
      throw new AccountServiceError("invalid_workflow_source", 400);
    if (input.trigger === "workflow_quota") {
      const realm = this.repository.getRealm(input.realm_id);
      if (!realm || realm.auth_epoch !== input.expected_epoch) throw new AccountServiceError("epoch_conflict");
      const pending = realm?.pending_operation_id ? this.repository.getOperation(realm.pending_operation_id) : undefined;
      const original = input.original_operation_id ? this.repository.getOperation(input.original_operation_id) : undefined;
      let trigger = pending?.before_auth_epoch === input.expected_epoch ? pending.quota_trigger : undefined;
      trigger ??= original?.realm_id === input.realm_id ? original.quota_trigger : undefined;
      trigger ??= realm?.active_account_id
        ? this.repository.getQuotaTrigger(input.realm_id, realm.active_account_id, input.expected_epoch!, input.required_pool_ids) : undefined;
      if (!trigger && input.quota_window && input.quota_window !== "unknown" && realm?.active_account_id) {
        const model = input.model_id ?? input.required_model_ids?.[0];
        const pools = this.resolveModelPools(model);
        const mapped = this.repository.listQuotaSnapshots(input.realm_id, realm.active_account_id)
          .filter(snapshot => model && quotaPoolCoversModel(snapshot, model));
        const poolId = pools.length === 1 ? pools[0] : mapped.length === 1 ? mapped[0]!.pool_id : undefined;
        if (poolId) trigger = this.repository.recordQuotaTrigger(input.realm_id, {
          account_id: realm.active_account_id, auth_epoch: input.expected_epoch!, pool_id: poolId,
          window: input.quota_window, observed_at: this.clock.toISOString(), source: "current_turn",
        });
      }
      input = { ...input, quota_trigger: trigger };
    }
    const result = this.acceptOperation(input, input);
    if (result.phase === "queued" && this.repository.getRealm(input.realm_id)?.pending_operation_id === result.operation_id)
      this.quotaRefreshes.get(input.realm_id)?.abort.abort();
    return result;
  }

  private demandWaitReference(demand: AgyPendingDemand): WorkflowWaitReference {
    const saved = demand.opaque_recovery_ref as Partial<WorkflowWaitReference> | undefined;
    const originalId = saved?.original_operation_id ?? demand.fairness_key;
    const original = this.repository.getOperation(originalId);
    return {
      original_operation_id: originalId,
      consumer_id: saved?.consumer_id ?? original?.consumer_id,
      workflow_id: saved?.workflow_id ?? original?.workflow_id,
      source_run_id: saved?.source_run_id ?? original?.source_run_id,
    };
  }

  private discardOperationWait(operation: AgyAccountOperation): void {
    this.workflowWaitDiscarded?.({
      original_operation_id: operation.original_operation_id ?? operation.operation_id,
      workflow_id: operation.workflow_id,
      source_run_id: operation.source_run_id,
    });
  }

  private discardCancelledSwitchRetries(operation: AgyAccountOperation): void {
    const originalId = operation.original_operation_id ?? operation.operation_id;
    for (const demand of this.repository.listDemands(operation.realm_id)) {
      if (this.demandWaitReference(demand).original_operation_id === originalId &&
          ["waiting", "deferred", "selected"].includes(demand.status))
        this.cancelWaitingDemand(operation.realm_id, demand, "operation_cancelled");
    }
  }

  private waitInvalidReason(
    realmId: string,
    generation: number,
    ref: WorkflowWaitReference,
  ): string | undefined {
    const original = this.repository.getOperation(ref.original_operation_id);
    if (!original || original.realm_id !== realmId) return "original_operation_missing";
    if (original.cancel_requested || ["completed", "failed", "cancelled"].includes(original.phase))
      return "original_operation_cancelled_or_finished";
    if (original.control_generation !== generation) return "control_generation_stale";
    const consumerId = ref.consumer_id ?? original.consumer_id;
    if (consumerId) {
      const consumer = this.consumers.find(item => this.consumerIds.get(item) === consumerId);
      // A missing consumer after restart must not authorize an orphaned switch.
      if (!consumer?.isWaitCurrent?.(ref)) return "consumer_source_invalid";
      return undefined;
    }
    if (ref.workflow_id || ref.source_run_id) {
      // Wait until its consumer is attached after startup; absence is not permission to switch.
      if (!this.workflowWaitValidator) return "workflow_validator_unavailable";
      try {
        if (!this.workflowWaitValidator(ref)) return "workflow_source_invalid";
      } catch {
        return "workflow_validator_unavailable";
      }
    }
    return undefined;
  }

  private cancelWaitingDemand(realmId: string, demand: AgyPendingDemand, reason: string): void {
    demand.status = "cancelled";
    demand.wake_at = null;
    demand.last_reason = reason;
    demand.revision++;
    this.repository.saveDemand(demand, realmId);
    const originalId = this.demandWaitReference(demand).original_operation_id;
    const realm = this.repository.getRealm(realmId);
    for (const related of this.repository.listOperations(realmId)) {
      if (
        (related.original_operation_id ?? related.operation_id) === originalId &&
        related.phase === "waiting" && realm?.pending_operation_id !== related.operation_id
      ) {
        related.cancel_requested = true;
        related.phase = "cancelled";
        related.completed_at = this.clock.toISOString();
        related.revision++;
        this.repository.saveOperation(related);
      }
    }
    const wait = this.repository.getDomainWait(realmId);
    const operation = wait?.operation_id ? this.repository.getOperation(wait.operation_id) : undefined;
    if (operation && (operation.original_operation_id ?? operation.operation_id) ===
      originalId)
      this.repository.clearDomainWait(realmId);
    this.workflowWaitDiscarded?.(this.demandWaitReference(demand));
  }

  private acceptOperation(
    input: AccountOperationRequest,
    trusted?: WorkflowAccountOperationRequest,
  ): OperationReceipt {
    if (this.closing) throw new AccountServiceError("account_service_closing");
    if (this.automationRealms.has(input.realm_id))
      throw new AccountServiceError("automation_change_in_progress");
    return this.deduplicate(
      `operation:${input.realm_id}`,
      input.request_id,
      input,
      () => {
        if (input.kind === "switch" && !trusted && input.model_id) {
          const target = getAgyModelCategory(input.model_id);
          if (target === "unknown")
            throw new AccountServiceError("agy_model_unknown", 409, "目标模型的配额池尚未确认，现有任务已保留");
        }
        const isManualOneShot =
          input.kind === "enroll" ||
          input.kind === "delete" ||
          input.kind === "probe" ||
          input.kind === "reauth" ||
          (input.kind === "switch" && input.selection?.mode === "explicit");
        let realm = this.repository.getRealm(input.realm_id);
        const expectedRealmRevision = realm?.revision ?? 0;
        if (!realm) {
          if (isManualOneShot) {
            realm = {
              realm_id: input.realm_id,
              owner: "devflow",
              active_account_id: null,
              auth_epoch: 0,
              phase: "idle",
              revision: 1,
              service_state: "stopped",
              desired_enabled: false,
              control_generation: 0,
            };
            this.repository.saveRealm(realm);
          } else {
            throw new AccountServiceError("realm_not_found", 404);
          }
        }
        if (input.kind === "cancel") {
          const op = input.operation_id
            ? this.repository.getOperation(input.operation_id)
            : undefined;
          if (!op || op.realm_id !== input.realm_id)
            throw new AccountServiceError("operation_not_found", 404);
          const receipt = () => ({ operation_id: op.operation_id, revision: op.revision, phase: op.phase });
          if (op.cancel_requested || op.completed_at || ["completed", "failed", "cancelled"].includes(op.phase) ||
              this.repository.getFinalAccountCommit(op.operation_id))
            return receipt();
          if (
            input.expected_revision !== undefined &&
            input.expected_revision > op.revision
          )
            throw new AccountServiceError("operation_revision_conflict");
          const originalId = op.original_operation_id ?? op.operation_id;
          this.discardCancelledSwitchRetries(op);
          for (const related of this.repository.listOperations(input.realm_id)) {
            if (
              (related.original_operation_id ?? related.operation_id) !== originalId ||
              ["completed", "failed", "cancelled"].includes(related.phase) ||
              this.repository.getFinalAccountCommit(related.operation_id)
            ) continue;
            related.cancel_requested = true;
            // 未在活动执行器中深层运行的操作（如脱钩等待、queued排队）直接收敛为 cancelled
            if (realm.pending_operation_id !== related.operation_id || related.phase === "queued" || related.phase === "waiting") {
              related.phase = "cancelled";
              related.completed_at = this.clock.toISOString();
              if (realm.pending_operation_id === related.operation_id) {
                realm.pending_operation_id = null;
                realm.phase = realm.service_state === "blocked" ? "blocked" : "idle";
                realm.revision++;
                this.repository.saveRealm(realm);
              }
            }
            related.revision++;
            this.repository.saveOperation(related);
            if (realm.pending_operation_id === related.operation_id) this.activeAbort?.abort();
          }
          const cancelled = this.repository.getOperation(op.operation_id)!;
          this.discardOperationWait(cancelled);
          return {
            operation_id: cancelled.operation_id,
            revision: cancelled.revision,
            phase: cancelled.phase,
          };
        }
        if (realm.last_error === "process_stop_unconfirmed")
          throw new AccountServiceError("process_stop_unconfirmed");
        if (
          (input.kind === "reauth" ||
            (input.kind === "enroll" && input.mode !== "capture_current")) &&
          !this.enrollmentService.isLoginAvailable()
        )
          throw new AccountServiceError(
            "interactive_login_capability_unverified",
          );
        if (
          !isManualOneShot &&
          (realm.service_state !== "running" ||
            !realm.desired_enabled ||
            !this.authHost.isDomainLockHeld(input.realm_id))
        )
          throw new AccountServiceError("account_service_not_running");
        if (
          input.expected_epoch !== undefined &&
          input.expected_epoch !== realm.auth_epoch
        )
          throw new AccountServiceError("epoch_conflict");
        if (
          input.expected_revision !== undefined &&
          input.expected_revision !== expectedRealmRevision
        )
          throw new AccountServiceError("realm_revision_conflict");
        const settings = this.initializeSettings(input.realm_id);
        if (
          input.expected_settings_revision !== undefined &&
          input.expected_settings_revision !== settings.revision
        )
          throw new AccountServiceError("settings_revision_conflict");
        this.cleanStalePendingOperationLocked(input.realm_id);
        const currentRealm = this.repository.getRealm(input.realm_id);
        if (currentRealm?.pending_operation_id) {
          const op = this.repository.getOperation(currentRealm.pending_operation_id);
          if (
            trusted && op &&
            op.before_auth_epoch === input.expected_epoch &&
            op.trigger.startsWith("workflow")
          ) {
            // A prelaunch consumer can join only before the selection snapshot.
            // Persist its demand now, even before its Run reaches account wait.
            if (op.phase === "queued") {
              op.required_pool_ids = [...new Set([...op.required_pool_ids, ...trusted.required_pool_ids!])];
              op.required_model_ids = [...new Set([...op.required_model_ids,
                ...(trusted.model_id ? [trusted.model_id] : []), ...(trusted.required_model_ids ?? [])])];
              if (trusted.allowed_account_ids != null)
                op.allowed_account_ids = op.allowed_account_ids === null ? trusted.allowed_account_ids :
                  op.allowed_account_ids.filter(id => trusted.allowed_account_ids!.includes(id));
              if (trusted.night_pool === "strict") op.night_pool = "strict";
              op.revision++;
              this.repository.saveOperation(op);
            }
            return {
              operation_id: op.operation_id,
              revision: op.revision,
              phase: op.phase,
            };
          }
          throw new AccountServiceError("operation_in_progress");
        }
        if (input.account_id) {
          const account = this.repository.getAccount(
            input.realm_id,
            input.account_id,
          );
          if (!account) throw new AccountServiceError("account_not_found", 404);
          if (
            input.expected_account_revision !== undefined &&
            account.revision !== input.expected_account_revision
          )
            throw new AccountServiceError("account_revision_conflict");
          if (
            input.expected_identity &&
            input.expected_identity.toLowerCase() !==
              account.identity.email.toLowerCase()
          )
            throw new AccountServiceError("identity_conflict");
          if (input.kind === "delete" && account.id === realm.active_account_id)
            throw new AccountServiceError("account_in_use");
        }
        const context = this.managementSelectionContext(input.realm_id, input.model_id);
        const activeCat = trusted ? this.getActiveCategory(input.realm_id).category : context.category;
        const model = trusted || input.kind === "probe" ? input.model_id : context.model_id ?? undefined;
        let pools = input.kind === "switch" ? trusted?.required_pool_ids ?? context.required_pool_ids : [];
        if (pools.length === 1 && pools[0] === "global") {
          if (model) {
            const cat = getAgyModelCategory(model);
            if (cat === "gemini") pools = ["Gemini Models", "global"];
            else if (cat === "other") pools = ["Claude and GPT models", "global"];
          } else if (activeCat === "gemini") {
            pools = ["Gemini Models", "global"];
          } else if (activeCat === "other") {
            pools = ["Claude and GPT models", "global"];
          }
        }
        const op = AgyAccountOperationSchema.parse({
          operation_id: randomUUID(),
          realm_id: input.realm_id,
          revision: 1,
          kind: input.kind,
          trigger:
            trusted?.trigger ??
            (input.kind === "maintenance"
              ? "maintenance"
              : input.kind === "enroll" || input.kind === "reauth"
                ? "enrollment"
                : input.selection?.mode === "explicit"
                  ? "manual_explicit"
                  : "manual_auto"),
          selection: input.selection ?? { mode: "auto" },
          target_account_id:
            input.selection?.mode === "explicit"
              ? input.selection.account_id
              : input.account_id,
          before_account_id: realm.active_account_id ?? undefined,
          before_auth_epoch: realm.auth_epoch,
          control_generation: realm.control_generation,
          expected_settings_revision: settings.revision,
          expected_account_revision: input.expected_account_revision,
          request_id: input.request_id,
          request_digest: createHash("sha256")
            .update(JSON.stringify(input))
            .digest("hex"),
          phase: "queued",
          created_at: this.clock.toISOString(),
          deadline_at: new Date(
            this.clock.now() +
              (input.kind === "enroll" || input.kind === "reauth"
                ? 900
                : settings.switch_timeout_seconds) *
                1000,
          ).toISOString(),
          required_pool_ids: pools,
          quota_trigger: trusted?.quota_trigger,
          required_model_ids: [
            ...new Set([
              ...(model ? [model] : []),
              ...(trusted?.required_model_ids ?? []),
            ]),
          ],
          model_id: model,
          account_id: input.account_id,
          alias: input.alias,
          mode: input.mode,
          reauth_disposition: input.reauth_disposition,
          expected_identity: input.expected_identity,
          selected_account_ids: input.selected_account_ids ?? [],
          allowed_account_ids: trusted?.allowed_account_ids ?? null,
          night_pool: trusted?.night_pool ?? "normal",
          source_event_key: trusted?.source_event_key,
          consumer_id: trusted?.consumer_id,
          workflow_id: input.workflow_id ?? (trusted as any)?.workflow_id,
          source_run_id: input.source_run_id ?? (trusted as any)?.source_run_id,
          original_operation_id: input.original_operation_id ?? (trusted as any)?.original_operation_id,
        });
        this.repository.saveOperation(op);
        if (input.kind === "switch" && !trusted) this.repository.putRecord(
          "agy_switch_context", op.operation_id, input.realm_id, { explicit_model_id: input.model_id ?? null },
        );
        realm.pending_operation_id = op.operation_id;
        realm.phase = "queued";
        realm.revision++;
        this.repository.saveRealm(realm);
        return {
          operation_id: op.operation_id,
          revision: op.revision,
          phase: op.phase,
        };
      },
    );
  }

  // 启动收敛
  async reconcileStartup(): Promise<void> {
    await this.reconcileCategoryOccupancy();
    for (const realm of this.repository.listRealms()) {
      try {
        const refresh = this.repository.getRecord<QuotaRefreshState>("agy_quota_refresh", realm.realm_id);
        if (refresh?.status === "running" && !this.quotaRefreshes.has(realm.realm_id)) {
          const interrupted = { ...refresh, status: "failed" as const,
            error: "refresh_interrupted", phase: undefined, pending_account_ids: [], finished_at: this.clock.toISOString() };
          this.writeQuotaRefreshState(realm.realm_id, interrupted);
          this.saveQuotaRefreshAudit(realm.realm_id, interrupted, "quota_refresh_finished", {
            status: interrupted.status, reason: interrupted.error, interrupted_phase: refresh.phase,
            queued_at: interrupted.started_at, finished_at: interrupted.finished_at,
          });
        }
        if (realm.desired_enabled) {
          await this.start({
            realmId: realm.realm_id,
            requestId: `restart_${randomUUID()}`,
          });
          await this.reconciler.reconcileStartup(realm.realm_id);
          const current = this.repository.getRealm(realm.realm_id);
          if (current && this.probeExitConfirmed(current)) this.requestQuotaRefresh(realm.realm_id, true);
        } else {
          // N04 修复：desired_enabled = false 的域保持 stopped，不改 desired=true
          // 仅当存在残留未收尾操作时才进入专用 cleanup 周期
          const hasResidual = this.repository
            .listOperations(realm.realm_id)
            .some((op) => op.phase !== "completed" && op.phase !== "failed" && op.phase !== "cancelled");
          if (hasResidual) {
            if (!this.authHost.isDomainLockHeld(realm.realm_id)) {
              const lock = await this.authHost.acquireDomainLock(realm.realm_id);
              if (!lock.acquired) throw new AccountServiceError("domain_owned_elsewhere");
              this.domainLockRelease = lock.release;
            }
            this.ownedRealms.add(realm.realm_id);
            await this.reconciler.reconcileStartup(realm.realm_id);
            const cleaned = this.repository.getRealm(realm.realm_id)!;
            if (!cleaned.pending_operation_id && cleaned.phase !== "blocked") {
              await this.domainLockRelease?.();
              this.domainLockRelease = undefined;
              this.ownedRealms.delete(realm.realm_id);
              cleaned.service_state = "stopped";
              cleaned.last_error = undefined;
              cleaned.revision++;
              this.repository.saveRealm(cleaned);
            }
          }
          const current = this.repository.getRealm(realm.realm_id)!;
          if (current.service_state !== "blocked") {
            current.service_state = "stopped";
            current.phase = "idle";
            this.repository.saveRealm(current);
          }
        }
      } catch (error) {
        const current = this.repository.getRealm(realm.realm_id)!;
        current.service_state = "blocked";
        current.last_error =
          error instanceof AccountServiceError
            ? error.code
            : "reconcile_failed";
        this.repository.saveRealm(current);
      }
    }
  }

  private async reconcileCategoryOccupancy(): Promise<void> {
    const realms = new Set(this.repository.listPermits()
      .filter(permit => permit.status === "issued" || permit.status === "started")
      .map(permit => permit.realm_id));
    for (const realmId of realms) {
      // A quota read holds the account domain. Periodic permit reconciliation
      // can sample the next tick without preempting every quota attempt.
      if (this.activeQuotaAttemptRealm === realmId) continue;
      await this.coordinator.enqueue(async () => {
        let release: (() => Promise<void>) | undefined;
        try {
          if (!this.authHost.isDomainLockHeld(realmId)) {
            const lock = await this.authHost.acquireDomainLock(realmId);
            if (!lock.acquired) return;
            release = lock.release;
          }
          // This is occupancy reconciliation only; never enable account management
          // or change credentials merely because a nonmanaged permit exists.
          await this.reconciler.reconcilePermits(realmId);
        } catch {
          // Failed or unknown observations retain their durable occupancy.
        } finally {
          await release?.();
        }
      });
    }
  }

  private async monitorActiveQuota(realmId: string, now: number): Promise<void> {
    const current = this.repository.getRealm(realmId);
    const active = this.repository.listPermits(realmId).filter(permit =>
      permit.usage_kind === "execution" && permit.status === "started" &&
      permit.account_id === current?.active_account_id && permit.auth_epoch === current?.auth_epoch);
    const listeners = this.consumers.filter(consumer => consumer.onQuotaExhausted);
    if (!active.length || !listeners.length) return;
    for (const consumer of this.consumers)
      if (consumer.allowsAutoSwitch && !await consumer.allowsAutoSwitch()) return;
    let realm = this.repository.getRealm(realmId);
    if (!realm?.active_account_id || realm.pending_operation_id || realm.phase !== "idle" ||
        realm.service_state !== "running" || !realm.desired_enabled) return;
    if (now - (this.lastActiveQuotaProbe.get(realmId) ?? 0) >= 60_000) {
      this.lastActiveQuotaProbe.set(realmId, now);
      // The verifier checks active identity and serializes only a read/capture;
      // it does not activate another account or probe the rest of the pool.
      await this.verifyActiveQuotaExhausted({ realm_id: realmId, account_id: realm.active_account_id,
        auth_epoch: realm.auth_epoch, required_pool_ids: [...new Set(active.flatMap(permit => this.resolveModelPools(permit.model_id)))],
        required_model_ids: active.flatMap(permit => permit.model_id ? [permit.model_id] : []) });
    }
    realm = this.repository.getRealm(realmId);
    if (!realm?.active_account_id || realm.pending_operation_id || realm.phase !== "idle") return;
    const pools = this.repository.listQuotaSnapshots(realmId, realm.active_account_id)
      .filter(pool => active.some(permit => permit.model_id && quotaPoolCoversModel(pool, permit.model_id)))
      .map(pool => pool.pool_id);
    const trigger = this.repository.getQuotaTrigger(realmId, realm.active_account_id, realm.auth_epoch, pools);
    if (trigger) for (const consumer of listeners) await consumer.onQuotaExhausted!(trigger);
  }

  private refreshExpiredQuota(realmId: string, now: number): void {
    const realm = this.repository.getRealm(realmId);
    if (this.quotaRefreshes.has(realmId) || this.coordinator.isBusy() || realm?.phase !== "idle" ||
        realm.pending_operation_id || !realm.active_account_id ||
        this.repository.listPermits(realmId).some(permit => permit.status !== "released")) return;
    const skew = this.initializeSettings(realmId).reset_clock_skew_seconds * 1000;
    const account = this.repository.getAccount(realmId, realm.active_account_id);
    if (!account || !["ready", "waiting_quota", "pending_quota"].includes(account.state) ||
        now < (this.nextQuotaCheck.get(account.id) ?? 0)) return;
    const due = this.repository.listQuotaSnapshots(realmId, account.id).some(snapshot => {
      const resetAt = getObservedFiveHourResetAt(snapshot);
      return resetAt !== undefined && now >= resetAt + skew;
    });
    if (!due) return;
    this.nextQuotaCheck.set(account.id, now + 5 * 60_000);
    this.requestQuotaRefresh(realmId, true);
  }

  // 定时驱动 tick（5 秒调用一次，无任务无网络请求）
  async tick(now: number): Promise<void> {
    if (this.closing || this.isTicking) return;
    this.isTicking = true;
    try {
      await this.reconcileCategoryOccupancy();
      for (const realm of this.repository.listRealms()) {
        const settings = this.repository.getSettings(realm.realm_id);
        if (settings) {
          const parts = new Intl.DateTimeFormat("sv-SE", {
            timeZone: settings.maintenance.timezone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          }).formatToParts(new Date(now));
          const component = (type: string) =>
            parts.find((p) => p.type === type)?.value ?? "";
          const date = `${component("year")}-${component("month")}-${component("day")}`;
          if (
            `${component("hour")}:${component("minute")}` >=
              settings.maintenance.local_report_time &&
            !this.repository.getRecord(
              "agy_local_report",
              `${realm.realm_id}:${date}`,
            )
          )
            this.repository.putRecord(
              "agy_local_report",
              `${realm.realm_id}:${date}`,
              realm.realm_id,
              this.maintenanceService.generateLocalReport(realm.realm_id),
            );
        }
        if (
          realm.service_state === "running" &&
          !this.authHost.isDomainLockHeld(realm.realm_id)
        ) {
          realm.service_state = "blocked";
          realm.phase = "blocked";
          realm.last_error = "domain_lock_lost";
          realm.revision++;
          this.repository.saveRealm(realm);
          // Lost ownership blocks new admission, never stops healthy commands.
          continue;
        }
        if (realm.service_state === "running" && this.probeExitConfirmed(realm)) {
          this.requestQuotaRefresh(realm.realm_id, true);
          continue;
        }
        if (realm.service_state === "running" && realm.phase === "idle" && !realm.pending_operation_id) {
          await this.monitorActiveQuota(realm.realm_id, now);
          // Monitoring can atomically admit one switch. Use its latest state.
          Object.assign(realm, this.repository.getRealm(realm.realm_id));
        }
        if (realm.pending_operation_id) {
          const operation = this.repository.getOperation(
            realm.pending_operation_id,
          );
          if (operation?.phase === "blocked" && operation.cancel_requested && !realm.desired_enabled) {
            await this.coordinator.enqueue(async () => {
              await this.reconciler.reconcileStartup(realm.realm_id);
              const cleaned = this.repository.getRealm(realm.realm_id)!;
              if (!cleaned.pending_operation_id && cleaned.phase !== "blocked") {
                cleaned.service_state = "stopping";
                cleaned.last_error = undefined;
                cleaned.revision++;
                this.repository.saveRealm(cleaned);
              }
            });
            // The existing stopping branch releases the lease on the next tick.
            continue;
          }
          if (operation?.phase === "waiting" && !operation.cancel_requested) {
            const reason = this.waitInvalidReason(realm.realm_id, realm.control_generation, {
              original_operation_id: operation.original_operation_id ?? operation.operation_id,
              workflow_id: operation.workflow_id,
              source_run_id: operation.source_run_id,
            });
            if (reason === "workflow_validator_unavailable") continue;
            if (reason) {
              operation.cancel_requested = true;
              operation.revision++;
              this.repository.saveOperation(operation);
              this.discardOperationWait(operation);
            }
          }
          if (
            operation &&
            operation.phase !== "blocked" &&
            (operation.cancel_requested ||
              operation.phase !== "waiting" ||
              (!!operation.retry_at &&
                now >= Date.parse(operation.retry_at))) &&
            (operation.cancel_requested ||
              !operation.retry_at ||
              now >= Date.parse(operation.retry_at))
          )
            await this.coordinator.enqueue(() =>
              this.driveOperation(operation),
            );
        } else if (realm.service_state === "running" && !this.coordinator.isBusy()) {
          // N03 / Q05 / R04 修复：当 pending_operation_id 为空时，扫描到期且同代次的有效 demand
          const dueDemands = this.repository.listDemands(realm.realm_id).filter((d) => {
            if ((d.status !== "waiting" && d.status !== "deferred") || !d.wake_at || now < Date.parse(d.wake_at)) {
              return false;
            }
            if (d.control_generation !== realm.control_generation) {
              this.cancelWaitingDemand(realm.realm_id, d, "control_generation_stale");
              return false;
            }
            const reason = this.waitInvalidReason(
              realm.realm_id, realm.control_generation, this.demandWaitReference(d),
            );
            if (reason) {
              if (reason !== "workflow_validator_unavailable")
                this.cancelWaitingDemand(realm.realm_id, d, reason);
              return false;
            }
            return true;
          });
          if (dueDemands.length > 0) {
            const dueDemand = dueDemands[0]!;
            const prevWake = dueDemand.wake_at;
            dueDemand.consumed_wake_key = dueDemand.wake_at!;
            dueDemand.wake_at = null;
            dueDemand.status = "selected";
            dueDemand.revision++;
            this.repository.saveDemand(dueDemand, realm.realm_id);

            const ref = this.demandWaitReference(dueDemand);

            await this.coordinator.enqueue(async () => {
              try {
                const current = this.repository.getRealm(realm.realm_id);
                const demand = this.repository.getDemand(dueDemand.demand_id);
                if (!current || !demand || demand.status !== "selected") return;
                const reason = current.control_generation !== demand.control_generation
                  ? "control_generation_stale"
                  : this.waitInvalidReason(current.realm_id, current.control_generation, ref);
                if (reason && reason !== "workflow_validator_unavailable") {
                  this.cancelWaitingDemand(current.realm_id, demand, reason);
                  return;
                }
                if (reason || current.service_state !== "running" || !current.desired_enabled)
                  throw new AccountServiceError(reason ?? "account_service_not_running");
                await this.requestWorkflowOperation({
                  realm_id: realm.realm_id,
                  request_id: randomUUID(),
                  kind: "switch",
                  trigger: "workflow_quota",
                  ...ref,
                  source_event_key: `wake_${dueDemand.demand_id}_${Date.now()}`,
                  required_pool_ids: dueDemand.required_pool_ids.length > 0 ? dueDemand.required_pool_ids : ["global"],
                  allowed_account_ids: dueDemand.allowed_account_ids,
                  night_pool: dueDemand.night_pool,
                  required_model_ids: dueDemand.required_model_keys,
                  quota_trigger: dueDemand.quota_trigger,
                  quota_window: dueDemand.quota_trigger?.window,
                  expected_epoch: current.auth_epoch,
                });
              } catch (err) {
                // Q05: 失败时不吞掉，恢复 waiting 状态，防止永久丢失唤醒
                const d = this.repository.getDemand(dueDemand.demand_id);
                if (d && d.status === "selected") {
                  d.status = "waiting";
                  d.wake_at = prevWake;
                  d.revision++;
                  this.repository.saveDemand(d, realm.realm_id);
                }
              }
            });
          }
        }
        const current = this.repository.getRealm(realm.realm_id)!;
        if (
          current.service_state === "stopping" &&
          !this.coordinator.isBusy() &&
          !current.pending_operation_id &&
          !this.repository
            .listPermits(realm.realm_id)
            .some((p) => p.status !== "released") &&
          !(await this.processHost.listManagedProcesses(realm.realm_id)).length
        ) {
          if (this.domainLockRelease) {
            await this.domainLockRelease();
            this.domainLockRelease = undefined;
          }
          current.service_state = "stopped";
          current.phase = "idle";
          current.revision++;
          this.repository.saveRealm(current);
          this.ownedRealms.delete(realm.realm_id);
          for (const op of this.repository.listOperations(realm.realm_id))
            if (op.kind === "stop" && op.phase === "stopping") {
              op.phase = "completed";
              op.completed_at = this.clock.toISOString();
              op.revision++;
              this.repository.saveOperation(op);
            }
        }
        if (current.service_state === "running" || current.service_state === "stopped")
          this.refreshExpiredQuota(realm.realm_id, now);
      }
    } finally {
      this.isTicking = false;
    }
  }

  private assertOperation(op: AgyAccountOperation, signal?: AbortSignal): void {
    const realm = this.repository.getRealm(op.realm_id)!;
    if (op.consumer_id && this.waitInvalidReason(op.realm_id, op.control_generation, {
      original_operation_id: op.original_operation_id ?? op.operation_id,
      consumer_id: op.consumer_id, source_run_id: op.source_run_id,
    })) throw new AccountServiceError("operation_cancelled");
    const isManualOneShot =
      op.kind === "enroll" ||
      op.kind === "delete" ||
      op.kind === "probe" ||
      op.kind === "reauth" ||
      (op.kind === "switch" && op.selection?.mode === "explicit");

    if (!this.authHost.isDomainLockHeld(op.realm_id))
      throw new AccountServiceError("domain_lock_lost");
    if (
      !realm ||
      realm.pending_operation_id !== op.operation_id ||
      realm.control_generation !== op.control_generation ||
      (!isManualOneShot && realm.service_state !== "running") ||
      this.repository.getOperation(op.operation_id)?.cancel_requested ||
      signal?.aborted
    )
      throw new AccountServiceError("operation_cancelled");
    if (op.deadline_at && this.clock.now() >= Date.parse(op.deadline_at))
      throw new AccountServiceError("operation_timeout");
    if (
      this.initializeSettings(op.realm_id).revision !==
      op.expected_settings_revision
    )
      throw new AccountServiceError("settings_revision_changed");
  }

  private saveStep(op: AgyAccountOperation, phase: string): void {
    op.phase = phase;
    op.revision++;
    this.repository.saveOperation(op);
    const realm = this.repository.getRealm(op.realm_id)!;
    realm.phase = phase;
    realm.revision++;
    this.repository.saveRealm(realm);
  }

  triggerOperationImmediate(operationId: string): void {
    setImmediate(() => {
      void this.coordinator
        .enqueue(async () => {
          const op = this.repository.getOperation(operationId);
          const realm = op ? this.repository.getRealm(op.realm_id) : undefined;
          if (
            op &&
            realm &&
            realm.pending_operation_id === op.operation_id &&
            op.phase !== "blocked" &&
            !op.completed_at
          ) {
            await this.driveOperation(op);
          }
        }, "interactive")
        .catch(() => {});
    });
  }

  private async driveOperation(original: AgyAccountOperation): Promise<void> {
    const executionStarted = this.clock.now();
    let op = this.repository.getOperation(original.operation_id)!;
    console.info(JSON.stringify({ time: this.clock.toISOString(), component: "agy-account", event: "operation_started",
      operation_id: op.operation_id, kind: op.kind, queue_ms: Math.max(0, executionStarted - Date.parse(op.created_at)) }));
    const initialRealm = op ? this.repository.getRealm(op.realm_id) : undefined;
    if (
      !op ||
      op.completed_at ||
      initialRealm?.pending_operation_id !== op.operation_id
    ) {
      return;
    }
    if (op.consumer_id && !op.cancel_requested) {
      const reason = this.waitInvalidReason(op.realm_id, op.control_generation, {
        original_operation_id: op.original_operation_id ?? op.operation_id,
        consumer_id: op.consumer_id, source_run_id: op.source_run_id,
      });
      if (reason) {
        op.cancel_requested = true;
        this.repository.saveOperation(op);
      }
    }
    this.activeAbort = new AbortController();
    const signal = this.activeAbort.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let temporaryLockRelease: (() => Promise<void>) | undefined;

    const isManualOneShot =
      op.kind === "enroll" ||
      op.kind === "delete" ||
      op.kind === "probe" ||
      op.kind === "reauth" ||
      (op.kind === "switch" && op.selection?.mode === "explicit");

    if (isManualOneShot && !this.authHost.isDomainLockHeld(op.realm_id)) {
      try {
        const lockRes = await this.authHost.acquireDomainLock(op.realm_id);
        if (lockRes.acquired && lockRes.release) {
          temporaryLockRelease = lockRes.release;
          this.domainLockRelease = lockRes.release;
          this.ownedRealms.add(op.realm_id);
        } else {
          op.error = "domain_lock_acquire_failed";
          this.finishOperation(op, "failed");
          this.activeAbort = undefined;
          return;
        }
      } catch (err) {
        op.error = err instanceof Error ? err.message : "domain_lock_acquire_failed";
        this.finishOperation(op, "failed");
        this.activeAbort = undefined;
        return;
      }
    }

    if (op.deadline_at && !["committed", "recovering"].includes(op.phase))
      timer = setTimeout(
        () => this.activeAbort?.abort(),
        Math.max(1, Date.parse(op.deadline_at) - this.clock.now()),
      );
    try {
      if (isManualOneShot && initialRealm?.service_state === "stopped" && initialRealm.desired_enabled &&
          initialRealm.phase !== "blocked") {
        await this.startOwned({ realmId: op.realm_id, requestId: `resume_${op.operation_id}` });
        // The automatic service now owns this lease beyond the one-shot request.
        temporaryLockRelease = undefined;
      }
      if (!["committed", "recovering"].includes(op.phase)) {
        if (op.original_operation_id && !op.cancel_requested) {
          const reason = this.waitInvalidReason(op.realm_id, op.control_generation, {
            original_operation_id: op.original_operation_id,
            workflow_id: op.workflow_id,
            source_run_id: op.source_run_id,
          });
          if (reason === "workflow_validator_unavailable") return;
          if (reason) {
            op.cancel_requested = true;
            op.revision++;
            this.repository.saveOperation(op);
            this.discardOperationWait(op);
            throw new AccountServiceError("operation_cancelled");
          }
        }
        this.assertOperation(op, signal);
        if (op.kind === "switch") {
          const result = await this.switchExecutor.execute({
            operationId: op.operation_id,
            realmId: op.realm_id,
            selection: op.selection,
            trigger: op.trigger,
            requiredPoolIds: op.required_pool_ids,
            modelId: op.model_id,
            requestId: op.request_id,
            expectedEpoch: op.before_auth_epoch,
            signal,
          });
          op = this.repository.getOperation(op.operation_id)!;
          op.result = { ...result };
          if (!result.success) {
            if (
              result.status === "no_eligible_account" &&
              op.trigger.startsWith("workflow")
            ) {
              op.retry_at = result.next_eligible_at ?? undefined;
              op.deadline_at = undefined; // Q05 修复：清除切号单次300秒超时，避免长等待提前超时
              this.repository.saveDomainWait({
                realm_id: op.realm_id,
                operation_id: op.operation_id,
                next_eligible_at: result.next_eligible_at ?? null,
                source_epoch: this.repository.getRealm(op.realm_id)!.auth_epoch,
                control_generation: op.control_generation,
                reason: "no_eligible_account",
                quota_trigger: op.quota_trigger,
                blocked_window: op.quota_trigger?.window,
                created_at: this.clock.toISOString(),
              });
              this.saveStep(op, "waiting");
              return;
            }
            throw new AccountServiceError(result.message ?? result.status);
          }
          this.saveStep(op, "committed");
        } else {
          await this.executeAccountOperation(op, signal);
          op = this.repository.getOperation(op.operation_id)!;
          if (op.completed_at) return;
        }
      }
      const currentRealm = this.repository.getRealm(op.realm_id);
      const delivered = await this.deliverConsumers(op);
      if (delivered || op.cancel_requested || currentRealm?.service_state === "stopping")
        this.finishOperation(
          op,
          op.cancel_requested ? "cancelled" : op.error ? "failed" : "completed",
        );
    } catch (error) {
      op = this.repository.getOperation(op.operation_id)!;
      op.error =
        error instanceof Error ? error.message : "account_operation_failed";
      try {
        const isProcessStopUnconfirmed =
          (error as any)?.code === "PROCESS_STOP_UNCONFIRMED" ||
          (error as any)?.name === "ProcessStopUnconfirmedError";
        if (
          isProcessStopUnconfirmed ||
          [
            "external_change",
            "identity_mismatch",
            "domain_lock_lost",
            "managed_processes_not_stopped",
          ].includes(op.error)
        ) {
          if (isProcessStopUnconfirmed) {
            op.phase = "blocked";
            this.repository.saveOperation(op);
            const realm = this.repository.getRealm(op.realm_id);
            if (realm) {
              realm.phase = "blocked";
              realm.service_state = "blocked";
              realm.last_error = "process_stop_unconfirmed";
              realm.revision++;
              this.repository.saveRealm(realm);
            }
          }
          throw error;
        }
        if (op.kind === "delete" && op.before_secret_ref) throw error;
        await this.rollbackOperation(op);
        if (
          [
            "network_wait",
            "account_identity_in_use",
            "candidate_selection_incomplete",
            "quota_trigger_unconfirmed",
            "automatic_switch_policy_conflict",
            "model_catalog_unavailable",
            "model_catalog_unverified",
            "model_access_probe_failed",
            "agy_model_probe_timeout",
          ].includes(op.error) &&
          op.trigger.startsWith("workflow") &&
          !op.cancel_requested
        ) {
          await this.enterDomainWait(op.realm_id, op, op.error, {
            next_eligible_at: ["quota_trigger_unconfirmed", "automatic_switch_policy_conflict"].includes(op.error)
              ? null : new Date(this.clock.now() + 60_000).toISOString(),
          });
          return;
        }
        if (
          op.trigger.startsWith("workflow") &&
          op.error === "no_eligible_account" &&
          !op.cancel_requested
        ) {
          const wait = computeDomainWait(
            this.repository
              .listAccounts(op.realm_id)
              .filter(
                (a) =>
                  !op.allowed_account_ids ||
                  op.allowed_account_ids.includes(a.id),
              ),
            this.repository.listQuotaSnapshots(op.realm_id),
            op.required_pool_ids,
            this.clock.now(),
            {
              allowedAccountIds: op.allowed_account_ids,
              requiredModelIds: op.required_model_ids,
            },
          );
          await this.enterDomainWait(op.realm_id, op, "no_eligible_account", wait);
          return;
        }
        const currentRealm = this.repository.getRealm(op.realm_id);
        const delivered = await this.deliverConsumers(op);
        if (delivered || op.cancel_requested || currentRealm?.service_state === "stopping")
          this.finishOperation(
            op,
            op.cancel_requested || op.error === "operation_cancelled"
              ? "cancelled"
              : "failed",
          );
      } catch (err: any) {
        op.error = op.error ?? String(err?.message || err);
        // An unverified rollback must retain its durable intent for startup
        // reconciliation. It is not a completed failure with a known identity.
        const rollbackUnconfirmed = !!op.before_secret_ref;
        if (rollbackUnconfirmed) this.saveStep(op, "blocked");
        else this.finishOperation(op, "failed");
        const realm = this.repository.getRealm(op.realm_id);
        if (realm) {
          if (rollbackUnconfirmed) {
            realm.phase = "blocked";
            realm.service_state = "blocked";
          }
          realm.last_error = rollbackUnconfirmed ? String(err?.message || err) : op.error;
          realm.revision++;
          this.repository.saveRealm(realm);
        }
      }
    } finally {
      console.info(JSON.stringify({ time: this.clock.toISOString(), component: "agy-account", event: "operation_finished",
        operation_id: op.operation_id, phase: this.repository.getOperation(op.operation_id)?.phase,
        execution_ms: Math.max(0, this.clock.now() - executionStarted) }));
      if (timer) clearTimeout(timer);
      this.activeAbort = undefined;
      if (temporaryLockRelease) {
        const latestOp = this.repository.getOperation(op.operation_id);
        const latestRealm = this.repository.getRealm(op.realm_id);
        const isBlocked =
          latestOp?.phase === "blocked" ||
          latestRealm?.phase === "blocked" ||
          latestRealm?.service_state === "blocked";
        if (!isBlocked) {
          try {
            await temporaryLockRelease();
            if (this.domainLockRelease === temporaryLockRelease) {
              this.domainLockRelease = undefined;
              this.ownedRealms.delete(op.realm_id);
            }
          } catch {
            // Keep ownership so stop/close can retry releasing the same lease.
            if (latestRealm) {
              latestRealm.service_state = "blocked";
              latestRealm.phase = "blocked";
              latestRealm.last_error = "domain_lock_release_failed";
              latestRealm.revision++;
              this.repository.saveRealm(latestRealm);
            }
          }
        }
      }
    }
  }

  private async enterDomainWait(
    realmId: string,
    op: AgyAccountOperation,
    reason: string,
    waitResult: { next_eligible_at: string | null },
  ): Promise<void> {
    const current = this.repository.getRealm(realmId)!;
    op.retry_at = waitResult.next_eligible_at ?? undefined;
    op.deadline_at = undefined; // Q05 修复：清除切号单次300秒超时
    op.before_auth_epoch = current.auth_epoch;
    op.before_secret_ref = current.active_secret_ref;
    op.installed_secret_ref = undefined;
    op.install_target_ref = undefined;

    // 持久化待处理需求 AgyPendingDemand (N03 修复)
    const existingDemand = op.workflow_id
      ? this.repository.listDemands(realmId).find((d) => d.consumer_id === op.workflow_id)
      : undefined;

    const origOpId = op.original_operation_id ?? op.operation_id;
    const demand: AgyPendingDemand = {
      demand_id: existingDemand?.demand_id ?? `demand_${randomUUID()}`,
      revision: (existingDemand?.revision ?? 0) + 1,
      demand_generation: (existingDemand?.demand_generation ?? 0) + 1,
      consumer_id: op.workflow_id ?? op.operation_id,
      opaque_recovery_ref: {
        original_operation_id: origOpId,
        consumer_id: op.consumer_id,
        workflow_id: op.workflow_id,
        source_run_id: op.source_run_id,
      },
      first_wait_at: existingDemand?.first_wait_at ?? this.clock.toISOString(),
      fairness_key: existingDemand?.fairness_key ?? origOpId,
      source_revision: 1,
      policy_revision: 1,
      settings_revision: 1,
      control_generation: op.control_generation,
      required_model_keys: op.required_model_ids,
      quota_trigger: op.quota_trigger,
      required_pool_ids: op.required_pool_ids,
      allowed_account_ids: op.allowed_account_ids,
      night_pool: op.night_pool,
      status: "waiting",
      wake_at: waitResult.next_eligible_at,
      last_reason: reason,
    };
    this.repository.saveDemand(demand, realmId);

    this.repository.saveDomainWait({
      realm_id: realmId,
      operation_id: op.operation_id,
      source_epoch: current.auth_epoch,
      control_generation: op.control_generation,
      next_eligible_at: waitResult.next_eligible_at,
      reason,
      quota_trigger: op.quota_trigger,
      blocked_window: op.quota_trigger?.window,
      created_at: this.clock.toISOString(),
    });

    this.saveStep(op, "waiting");
    current.pending_operation_id = null;
    this.repository.saveRealm(current);
  }

  private async deliverConsumers(op: AgyAccountOperation): Promise<boolean> {
    if (op.phase === "waiting") return true; // waiting 分支立即结束本次投递
    if (!this.authHost.isDomainLockHeld(op.realm_id)) {
      op.phase = "blocked";
      op.error = "domain_lock_lost";
      this.saveStep(op, "blocked");
      return false;
    }

    const finalCommit = this.repository.getFinalAccountCommit(op.operation_id);
    if (op.kind !== "delete") {
      // N05 修复：优先使用不可变 FinalAccountCommit 进行 guard 校验
      const targetRef =
        finalCommit?.secret_ref ??
        (op.result?.outcome === "restored"
          ? op.before_secret_ref
          : (op.installed_secret_ref ?? op.install_target_ref));

      if (targetRef && !(await this.authHost.compareActive(op.realm_id, targetRef))) {
        op.phase = "blocked";
        op.error = "external_change";
        this.saveStep(op, "blocked");
        return false;
      }
    }

    const realm = this.repository.getRealm(op.realm_id)!;
    const committedAccountId: string | null =
      finalCommit?.account_id ??
      (op.result?.outcome === "restored"
        ? op.before_account_id ?? null
        : (op.target_account_id ?? realm.active_account_id));
    const committedAuthEpoch: number =
      finalCommit?.auth_epoch ??
      (typeof op.result?.auth_epoch === "number" ? (op.result.auth_epoch as number) : realm.auth_epoch);
    const outcome = finalCommit?.outcome ?? (op.result?.outcome === "restored" ? "restored" : "switched");

    for (const ref of op.consumer_refs) {
      if (ref.delivered) continue;

      // D03 修复：以真实参与者与恢复意图决定投递；无参与者直接收尾
      const savedObj = ref.saved_ref as Record<string, unknown> | undefined;
      const savedRuns = savedObj?.runs;
      const hasActualWork =
        Array.isArray(savedRuns)
          ? savedRuns.length > 0
          : !!savedObj && Object.keys(savedObj).length > 0;

      // 如果该参与者没有受影响的恢复任务，直接收尾，不阻断手动 one-shot
      if (!hasActualWork) {
        ref.delivered = true;
        this.saveStep(op, "recovering");
        continue;
      }

      // 确有恢复任务时，严格核查 realm 状态与代次
      const currentRealm = this.repository.getRealm(op.realm_id);
      if (
        !currentRealm ||
        currentRealm.service_state !== "running" ||
        currentRealm.control_generation !== op.control_generation ||
        op.cancel_requested
      ) {
        return false;
      }
      const consumer = this.consumers.find(
        (c) => this.consumerIds.get(c) === ref.consumer_id,
      );
      if (!consumer) {
        op.error = "consumer_unavailable";
        this.saveStep(op, "recovering");
        return false;
      }
      if (committedAccountId) {
        try {
          await consumer.onAccountCommitted({
            realm_id: op.realm_id,
            operation_id: op.operation_id,
            account_id: committedAccountId,
            auth_epoch: committedAuthEpoch,
            saved_ref: ref.saved_ref,
            outcome,
            original_operation_id: op.original_operation_id,
            workflow_id: op.workflow_id,
            model_selection_required: (finalCommit?.model_selection_required ?? op.result?.model_selection_required) === true,
          });
        } catch {
          this.saveStep(op, "recovering");
          return false;
        }
      }
      ref.delivered = true;
      this.saveStep(op, "recovering");
    }
    return true;
  }

  private finishOperation(
    op: AgyAccountOperation,
    phase: "completed" | "failed" | "cancelled",
  ): void {
    this.repository.transaction(() => {
      op.phase = phase;
      op.completed_at = this.clock.toISOString();
      op.revision++;
      this.repository.saveOperation(op);
      const realm = this.repository.getRealm(op.realm_id)!;
      if (realm.pending_operation_id === op.operation_id) {
        realm.pending_operation_id = null;
        if (realm.service_state === "stopping" || realm.service_state === "stopped") {
          realm.phase = "stopped";
        } else if (realm.service_state === "blocked" || realm.phase === "blocked") {
          realm.phase = "blocked";
        } else {
          realm.phase = "idle";
        }
        realm.revision++;
        this.repository.saveRealm(realm);
      }
      if (!["probe", "maintenance", "reauth"].includes(op.kind))
        this.repository.clearDomainWait(op.realm_id);
      const seq =
        (this.repository.listAudits(op.realm_id, 1)[0]?.event_seq ?? 0) + 1;
      this.repository.saveAudit({
        audit_id: randomUUID(),
        realm_id: op.realm_id,
        event_seq: seq,
        operation_id: op.operation_id,
        account_id: realm.active_account_id ?? undefined,
        action: phase,
        details: { kind: op.kind, trigger: op.trigger, error: op.error },
        timestamp: this.clock.toISOString(),
      });
    });
  }

  private async executeAccountOperation(
    op: AgyAccountOperation,
    signal: AbortSignal,
  ): Promise<void> {
    this.assertOperation(op, signal);
    if (op.kind === "delete") {
      const startedMs = Date.now();
      const account = this.repository.getAccount(op.realm_id, op.account_id!);
      const realm = this.repository.getRealm(op.realm_id)!;
      if (!account || realm.active_account_id === account.id || realm.active_secret_ref === account.secret_ref ||
          await this.authHost.compareActive(op.realm_id, account.secret_ref))
        throw new AccountServiceError("account_in_use");
      this.assertOperation(op, signal);
      this.repository.transaction(() => {
        op.before_secret_ref = account.secret_ref;
        this.saveStep(op, "deleting");
        this.repository.deleteAccount(account.id);
      });
      await this.authHost.deleteSaved(op.realm_id, account.secret_ref);
      op.result = { deleted: true, local_ms: Date.now() - startedMs };
      this.saveStep(op, "committed");
      return;
    }
    if (op.kind === "enroll" && op.mode === "capture_current") {
      this.saveStep(op, "capturing");
      const result = await this.enrollmentService.enrollCurrentAccount(op.realm_id, op.alias ?? "", {
        operation_id: op.operation_id,
        auth_epoch: Math.max(1, op.before_auth_epoch ?? 0),
        signal,
        onCurrentSaved: (account, alreadyManaged) => {
          this.assertOperation(op, signal);
          const touched = this.repository.getAccount(op.realm_id, account.id);
          if (touched) {
            touched.last_used_at = this.clock.toISOString();
            this.repository.saveAccount(touched);
          }
          const current = this.repository.getRealm(op.realm_id)!;
          if (current.active_account_id !== account.id) current.auth_epoch++;
          current.active_account_id = account.id;
          current.active_secret_ref = account.secret_ref;
          current.last_capture_at = this.clock.toISOString();
          if (current.service_state !== "blocked") current.last_error = undefined;
          current.revision++;
          this.repository.saveRealm(current);
          op.result = {
            account_id: account.id, active_account_id: account.id, email: account.identity.email,
            already_managed: alreadyManaged, auth_epoch: current.auth_epoch, outcome: "current_login_synced",
          };
          this.saveStep(op, "committed");
        },
      });
      if (!result.success) throw new AccountServiceError(result.error ?? "enrollment_failed");
      return;
    }
    const quotaRotation = op.kind === "probe" || op.kind === "maintenance";
    { // 身份探测也可能刷新凭据，全部经过同一排他流程。
      if (["probe", "maintenance", "reauth"].includes(op.kind) && await this.quotaRotationBusy(op.realm_id))
        throw new AccountServiceError("account_identity_in_use");
      const occupancy = (
        await Promise.all(this.consumers.map((c) => c.listOccupancy()))
      ).flat();
      if (
        occupancy.some((o) => !o.can_pause) ||
        (!this.initializeSettings(op.realm_id).pause_managed_for_manual_switch &&
          occupancy.length)
      )
        throw new AccountServiceError("managed_busy");
      this.saveStep(op, "quiescing");
      for (const consumer of this.consumers) {
        if (!(await consumer.listOccupancy()).length) continue;
        const { savedRef } = await consumer.prepareSwitch(op.operation_id);
        op.consumer_refs.push({
          consumer_id: this.consumerIds.get(consumer)!,
          saved_ref: savedRef,
          delivered: false,
        });
        this.saveStep(op, "quiescing");
        await consumer.quiesce(op.operation_id);
        if (!(await consumer.confirmStopped(op.operation_id)))
          throw new AccountServiceError("managed_processes_not_stopped");
      }
      const processes = await this.processHost.listManagedProcesses(op.realm_id);
      if (
        processes.length &&
        !(await this.processHost.confirmProcessesStopped(
          processes.map((p) => p.pid),
          30_000,
        ))
      )
        throw new AccountServiceError("managed_processes_not_stopped");
      this.assertOperation(op, signal);
      const checkRealm = this.repository.getRealm(op.realm_id)!;
      if (!quotaRotation && checkRealm.active_secret_ref &&
          !(await this.authHost.compareActive(op.realm_id, checkRealm.active_secret_ref))) {
        throw new AccountServiceError("external_change");
      }
    }
    const realm = this.repository.getRealm(op.realm_id)!;
    this.assertOperation(op, signal);
    this.saveStep(op, "capturing");
    const beforeAcc = op.before_account_id
      ? this.repository.getAccount(op.realm_id, op.before_account_id)
      : undefined;
    let backup: Awaited<ReturnType<AuthHostPort["captureActive"]>>;
    let activeMatchesBefore: boolean;
    if (quotaRotation && beforeAcc) {
      // A completed AGY process may have renewed the current login since its
      // last snapshot. Verify the identity and use the live bytes for rollback.
      backup = await this.captureUsageCredential(op.realm_id, beforeAcc);
      if (!(await this.authHost.compareActive(op.realm_id, backup.secret_ref)))
        throw new AccountServiceError("external_change");
      this.assertOperation(op, signal);
      activeMatchesBefore = true;
    } else {
      if (quotaRotation && realm.active_secret_ref &&
          !(await this.authHost.compareActive(op.realm_id, realm.active_secret_ref)))
        throw new AccountServiceError("external_change");
      const activeInspection = await this.authHost.inspectActive(op.realm_id);
      activeMatchesBefore = !!beforeAcc &&
        ((await this.authHost.compareActive(op.realm_id, beforeAcc.secret_ref)) ||
          activeInspection.auth?.email?.toLowerCase() === beforeAcc.identity.email.toLowerCase());
      if (op.kind === "reauth" && op.reauth_disposition !== "activate" &&
          op.account_id !== op.before_account_id &&
          (!activeInspection.exists || !activeMatchesBefore ||
            !beforeAcc || ["reauth_required", "disabled", "incompatible"].includes(beforeAcc.state)))
        throw new AccountServiceError("original_login_not_restorable");
      backup = await this.authHost.captureActive(op.realm_id,
        activeMatchesBefore && op.before_account_id ? op.before_account_id : `backup_${op.operation_id}`);
    }
    op.before_secret_ref = backup.secret_ref;
    this.saveStep(op, "prepared");
    if (beforeAcc && activeMatchesBefore && (!quotaRotation || backup.secret_ref !== beforeAcc.secret_ref))
      this.saveCapture(op.realm_id, beforeAcc.id, backup);
    this.assertOperation(op, signal);
    if (op.kind === "enroll" || op.kind === "reauth") {
      if (!this.enrollmentService.isLoginAvailable())
        throw new AccountServiceError(
          "interactive_login_capability_unverified",
        );
      const keepSessionOnSuccess =
        op.kind === "reauth" &&
        (op.reauth_disposition === "activate" || op.account_id === op.before_account_id);
      const context = {
        operation_id: op.operation_id,
        auth_epoch: Math.max(1, realm.auth_epoch + 1),
        signal,
        model_id: op.model_id,
        keep_session_on_success: keepSessionOnSuccess,
      };
      {
        this.assertOperation(op, signal);
        this.saveStep(op, "login_intent");
        await this.authHost.clearActiveForLogin(op.realm_id, backup.secret_ref);
        const empty = await this.authHost.captureActive(
          op.realm_id,
          `login_${op.operation_id}`,
        );
        op.installed_secret_ref = empty.secret_ref;
        this.saveStep(op, "login_waiting");
      }
      this.assertOperation(op, signal);
      const epochRealm = this.repository.getRealm(op.realm_id)!;
      epochRealm.auth_epoch = context.auth_epoch;
      epochRealm.revision++;
      this.repository.saveRealm(epochRealm);
      const enrollmentContext = {
        ...context,
        onCurrentSaved: (account: AgyAccount) => {
          this.assertOperation(op, signal);
          if (op.reauth_disposition !== "activate" && account.id !== op.before_account_id) return;
          const touched = this.repository.getAccount(op.realm_id, account.id);
          if (touched) {
            touched.last_used_at = this.clock.toISOString();
            this.repository.saveAccount(touched);
          }
          const current = this.repository.getRealm(op.realm_id)!;
          current.active_account_id = account.id;
          current.active_secret_ref = account.secret_ref;
          current.last_capture_at = this.clock.toISOString();
          current.last_error = undefined;
          current.revision++;
          this.repository.saveRealm(current);
          op.result = { account_id: account.id, state: account.state, active_account_id: account.id,
            auth_epoch: current.auth_epoch, outcome: "current_login_synced" };
          this.finishOperation(op, "completed");
        },
        onCaptured: (capturedData: { account: any; secret_ref: string; credential_revision: number }) => {
          op.installed_secret_ref = capturedData.secret_ref;
          op.install_target_account_id = capturedData.account.id;
          op.result = {
            account_id: capturedData.account.id,
            state: capturedData.account.state,
          };
          this.saveStep(op, "captured_pending");
        },
      };
      const result =
        op.kind === "reauth"
          ? await this.enrollmentService.reauthAccount(
              op.realm_id,
              op.account_id!,
              this.repository.getAccount(op.realm_id, op.account_id!)!.identity
                .email,
              enrollmentContext,
            )
          : await this.enrollmentService.enrollNewAccount(
                op.realm_id,
                op.alias ?? "",
                enrollmentContext,
              );
      if (result.blocked)
        throw new AccountServiceError("managed_processes_not_stopped");
      if (!result.success || !result.account)
        throw new AccountServiceError(result.error ?? "enrollment_failed");
      if (op.completed_at) return;
      op.installed_secret_ref = result.account.secret_ref;
      op.install_target_account_id = result.account.id;
      op.result = {
        account_id: result.account.id,
        state: result.account.state,
      };
      this.saveStep(op, "enrollment_saved");
      if (op.kind === "enroll" && op.before_account_id === result.account.id)
        op.before_secret_ref = result.account.secret_ref;
    } else if (op.kind === "probe" || op.kind === "maintenance") {
      const ids =
        op.kind === "probe"
          ? [op.account_id!]
          : [...new Set(op.selected_account_ids)];
      const results: Array<{ id: string; ok: boolean; error?: string }> = [];
      for (const id of ids) {
        this.assertOperation(op, signal);
        const account = this.repository.getAccount(op.realm_id, id);
        if (!account) {
          results.push({ id, ok: false, error: "account_not_found" });
          continue;
        }
        const expected = op.installed_secret_ref ?? op.before_secret_ref;
        if (
          !expected ||
          !(await this.authHost.compareActive(op.realm_id, expected))
        )
          throw new AccountServiceError("external_change");
        if ((await this.processHost.findExternalAgyProcesses()).length)
          throw new AccountServiceError("account_identity_in_use");
        this.assertOperation(op, signal);
        op.install_target_ref = account.secret_ref;
        op.install_target_account_id = id;
        op.install_epoch =
          this.repository.getRealm(op.realm_id)!.auth_epoch + 1;
        this.saveStep(op, "install_intent");
        await this.authHost.activateSaved(op.realm_id, id, account.secret_ref, expected);
        this.assertOperation(op, signal);
        if (
          !(await this.authHost.compareActive(op.realm_id, account.secret_ref))
        )
          throw new AccountServiceError("identity_mismatch");
        const current = this.repository.getRealm(op.realm_id)!;
        current.auth_epoch = op.install_epoch;
        current.revision++;
        this.repository.saveRealm(current);
        op.installed_secret_ref = account.secret_ref;
        this.saveStep(op, "verifying");
        try {
          const timeoutMs = this.initializeSettings(op.realm_id).probe_timeout_seconds * 1000;
          const result = await this.probeAccountUsage(op.realm_id, account, timeoutMs, signal, op.model_id);
          this.assertOperation(op, signal);
          const capture = await this.captureUsageCredential(op.realm_id, account);
          this.saveCapture(op.realm_id, id, capture);
          op.installed_secret_ref = capture.secret_ref;
          if (op.before_account_id === id) op.before_secret_ref = capture.secret_ref;
          this.saveStep(op, "verifying");
          const pools = result.pools.filter((pool) => !op.model_id || quotaPoolCoversModel(pool, op.model_id));
          const validPools = result.pools.filter(pool => isQuotaPoolVerified(result, pool));
          const complete = op.model_id
            ? pools.length > 0 && pools.every(pool => isQuotaPoolVerified(result, pool))
            : validPools.length > 0;
          for (const pool of validPools) {
            const poolVerified = isQuotaPoolVerified(result, pool);
            this.repository.saveQuotaSnapshot({
              id: randomUUID(),
              realm_id: op.realm_id,
              account_id: id,
              auth_epoch: current.auth_epoch,
              pool_id: pool.pool_id,
              model_ids: pool.model_ids,
              plan_tier: result.plan_tier,
              source: "official_cli_usage",
              cli_version: result.cli_version,
              parser_revision: 1,
              executable_fingerprint: result.executable_fingerprint,
              capability_verified: poolVerified,
              observed_at: this.clock.toISOString(),
              windows: pool.windows,
            });
          }
          const latest = this.repository.getAccount(op.realm_id, id)!;
          const observedState = !validPools.length
            ? "pending_quota"
            : validPools.every((p) =>
                  p.windows.some((w) => w.remaining_fraction === 0),
                )
              ? "waiting_quota"
              : "ready";
          if (latest.state === "disabled")
            latest.state_before_disabled = observedState;
          else latest.state = observedState;
          latest.auth.last_authenticated_request_at = this.clock.toISOString();
          latest.auth.last_auth_error = undefined;
          latest.auth.last_local_auth_failure_revision = undefined;
          latest.revision++;
          if (validPools.length) {
            latest.enrollment_completed_at ??= this.clock.toISOString();
            latest.auth.quota_verification_pending = undefined;
          }
          this.repository.saveAccount(latest);
          results.push({
            id,
            ok: complete,
            error: complete ? undefined : "quota_capability_unavailable",
          });
        } catch (error) {
          if (
            (error as any)?.code === "PROCESS_STOP_UNCONFIRMED" ||
            (error as any)?.name === "ProcessStopUnconfirmedError" ||
            (error instanceof AccountServiceError &&
              error.code === "identity_mismatch")
          )
            throw error;
          const code = (error as { code?: string; message?: string })?.code ??
            (error as { message?: string })?.message ?? "";
          const authFailed = /^(authentication_required|invalid_grant|unauthenticated|auth_invalid|login_required|HTTP_401)$/i.test(code);
          if (authFailed && account.state !== "disabled") {
            const latest = this.repository.getAccount(op.realm_id, id);
            if (latest?.credential_revision === account.credential_revision)
              this.repository.saveAccount({ ...latest, state: "reauth_required", revision: latest.revision + 1,
                auth: { ...latest.auth, last_auth_error: "authentication_required",
                  last_local_auth_failure_revision: latest.credential_revision } });
          }
          results.push({ id, ok: false, error: authFailed ? "authentication_required" : "probe_failed" });
          if (signal.aborted)
            throw new AccountServiceError("operation_cancelled");
          break; // A network failure must not turn into whole-pool probing.
        }
        this.saveStep(op, "maintenance_checking");
      }
      op.result = { checked_accounts: results };
      if (op.kind === "probe") op.error = results[0]?.error;
    } else if (op.kind === "capability_check") {
      const hostCaps = await this.authHost.capabilities();
      const snapshot = {
        ...this.getCapabilitySnapshot(),
        host_platform: hostCaps.platform,
        host_version: hostCaps.version,
        dpapi_available: hostCaps.dpapi_available,
        cred_manager_available: hostCaps.cred_manager_available,
        named_mutex_available: hostCaps.named_mutex_available,
        encrypted_storage_available: hostCaps.encrypted_storage_available,
        credential_store_available: hostCaps.credential_store_available,
        domain_lock_available: hostCaps.domain_lock_available,
      };
      this.capabilitySnapshot = snapshot;
      op.result = {
        capabilities: snapshot,
      };
    } else throw new AccountServiceError("unsupported_operation", 400);
    await this.rollbackOperation(op);
  }

  private async activeAccountMatches(realmId: string, account: AgyAccount, secretRef?: string | null) {
    if (secretRef && await this.authHost.compareActive(realmId, secretRef)) return true;
    // Official CLI calls can refresh the token bytes without changing identity.
    const current = await this.authHost.inspectActive(realmId);
    return current.exists && !hasAccountIdentityMismatch(account) &&
      current.auth?.email?.trim().toLowerCase() === account.identity.email.trim().toLowerCase() &&
      (!account.identity.subject || !current.auth?.subject || current.auth.subject === account.identity.subject);
  }

  private async captureUsageCredential(realmId: string, account: AgyAccount) {
    // Quota reads do not themselves create a new credential generation. Reuse
    // an identical snapshot so the account/model access cache survives a run.
    const inspection = await this.authHost.inspectActive(realmId);
    const expectedEmail = account.identity.email.trim().toLowerCase();
    if (hasAccountIdentityMismatch(account) ||
        inspection.auth?.email && inspection.auth.email.trim().toLowerCase() !== expectedEmail ||
        account.identity.subject && inspection.auth?.subject && inspection.auth.subject !== account.identity.subject)
      throw new AccountServiceError("external_change");
    if (inspection.exists && await this.authHost.compareActive(realmId, account.secret_ref)) {
      return { secret_ref: account.secret_ref, credential_revision: account.credential_revision,
        auth: inspection.auth };
    }
    if (inspection.auth?.email?.trim().toLowerCase() !== expectedEmail ||
        account.identity.subject && inspection.auth?.subject && inspection.auth.subject !== account.identity.subject)
      throw new AccountServiceError("identity_unverified");
    const captured = await this.authHost.captureActive(realmId, account.id);
    if (captured.auth?.email?.trim().toLowerCase() !== expectedEmail ||
        account.identity.subject && captured.auth?.subject && captured.auth.subject !== account.identity.subject)
      throw new AccountServiceError("external_change");
    return captured;
  }

  private async probeAccountUsage(
    realmId: string,
    account: AgyAccount,
    timeoutMs: number,
    signal?: AbortSignal,
    modelId?: string,
    lifecycle?: Pick<import("./ports.js").AccountProbeOptions, "startupTimeoutMs" | "onProgress">,
  ): Promise<AccountProbeResult> {
    const before = await this.authHost.inspectActive(realmId);
    signal?.throwIfAborted();
    const observed = await this.probe.probeUsage({
      account_id: account.id,
      credential_revision: account.credential_revision,
      model_id: modelId,
      timeoutMs,
      signal,
      ...lifecycle,
    });
    signal?.throwIfAborted();
    const after = await this.authHost.inspectActive(realmId);
    if (observed.timings) this.audit?.record({ realm_id: realmId, account_id: account.id,
      action: "quota_probe_timing", details: observed.timings });
    const expected = account.identity.email.trim().toLowerCase();
    const emails = [before.auth?.email, after.auth?.email, observed.email];
    if (emails.some(email => email && email.trim().toLowerCase() !== expected) ||
        (account.identity.subject && [before.auth?.subject, after.auth?.subject]
          .some(subject => subject && subject !== account.identity.subject)) ||
        (before.auth?.subject && after.auth?.subject && before.auth.subject !== after.auth.subject))
      throw new AccountServiceError("external_change");
    // AGY 1.2.12 /usage contains quotas without an email. In that format,
    // require the host to identify the same account on both sides of the query.
    if (!observed.email && !(before.exists && after.exists &&
        before.auth?.email?.trim().toLowerCase() === expected &&
        after.auth?.email?.trim().toLowerCase() === expected))
      throw new AccountServiceError("identity_unverified");
    if (observed.executable_fingerprint) {
      this.cachedExecutableFingerprint = observed.executable_fingerprint;
    }
    return observed;
  }

  private saveCapture(
    realmId: string,
    accountId: string,
    capture: {
      secret_ref: string;
      credential_revision: number;
      auth?: Partial<AgyAccount["auth"]>;
    },
    newLogin = false,
  ): void {
    const account = this.repository.getAccount(realmId, accountId)!;
    if ((capture.auth?.email && capture.auth.email.trim().toLowerCase() !== account.identity.email.trim().toLowerCase()) ||
        (capture.auth?.subject && account.identity.subject && capture.auth.subject !== account.identity.subject))
      throw new AccountServiceError("external_change");
    if (capture.credential_revision < account.credential_revision)
      throw new AccountServiceError("credential_revision_stale");
    if (newLogin && account.state === "reauth_required") {
      account.state = "pending_quota";
      account.auth.last_auth_error = undefined;
      account.auth.last_local_auth_failure_revision = undefined;
      account.auth.quota_verification_pending = true;
    }
    account.secret_ref = capture.secret_ref;
    account.credential_revision = capture.credential_revision;
    account.auth = { ...account.auth, ...capture.auth };
    account.revision++;
    this.repository.saveAccount(account);
  }

  private async rollbackOperation(op: AgyAccountOperation): Promise<void> {
    if (!op.before_secret_ref || (op.kind === "enroll" && op.mode === "capture_current")) return;
    if (!this.authHost.isDomainLockHeld(op.realm_id))
      throw new AccountServiceError("domain_lock_lost");
    let activeRef: string | undefined;
    for (const ref of [
      op.before_secret_ref,
      op.installed_secret_ref,
      op.install_target_ref,
    ])
      if (ref && (await this.authHost.compareActive(op.realm_id, ref))) {
        activeRef = ref;
        break;
      }
    if (activeRef !== op.before_secret_ref) {
      const external = await this.processHost.findExternalAgyProcesses();
      const sharedProbe = op.kind === "probe" || op.kind === "maintenance" || op.kind === "reauth";
      if ((sharedProbe && external.length) || external.some(isExternalAgyDesktopProcess))
        throw new AccountServiceError("account_identity_in_use");
    }
    if (!activeRef && op.install_target_account_id &&
        op.cancel_requested) {
      const target = this.repository.getAccount(op.realm_id, op.install_target_account_id);
      if (target) {
        try {
          const capture = await this.captureUsageCredential(op.realm_id, target);
          if (await this.authHost.compareActive(op.realm_id, capture.secret_ref)) {
            activeRef = capture.secret_ref;
            op.installed_secret_ref = capture.secret_ref;
            this.saveCapture(op.realm_id, target.id, capture);
          }
        } catch {
          // The current credential could belong to an external login.
        }
      }
    }
    if (!activeRef) throw new AccountServiceError("external_change");
    this.saveStep(op, "rollback_required");
    if (
      !(await this.authHost.compareActive(op.realm_id, op.before_secret_ref))
    ) {
      await this.authHost.restoreBackup(op.realm_id, op.before_secret_ref, activeRef);
      if (
        !(await this.authHost.compareActive(op.realm_id, op.before_secret_ref))
      )
        throw new AccountServiceError("rollback_verification_failed");
      const realm = this.repository.getRealm(op.realm_id)!;
      realm.auth_epoch = Math.max(realm.auth_epoch, op.install_epoch ?? 0) + 1;
      realm.revision++;
      this.repository.saveRealm(realm);
    }
    const realm = this.repository.getRealm(op.realm_id)!;
    realm.active_account_id = op.before_account_id ?? null;
    realm.active_secret_ref = op.before_secret_ref;
    if (op.kind === "probe" && !op.error && !op.cancel_requested && realm.last_error === "external_change")
      realm.last_error = undefined;
    realm.revision++;
    this.repository.saveRealm(realm);
    op.result = {
      ...op.result,
      outcome: "restored",
      active_account_id: realm.active_account_id,
      auth_epoch: realm.auth_epoch,
    };

    // CR17: 维护后安全恢复凭据后，核查原账号资格（enroll 操作不因待验额度标记失败）
    let beforeEligible = true;
    if (!op.cancel_requested &&
        op.before_account_id && op.kind !== "enroll" && op.kind !== "reauth" &&
        (op.kind !== "probe" || op.consumer_refs.length > 0)) {
      const beforeAcc = this.repository.getAccount(op.realm_id, op.before_account_id);
      if (!beforeAcc || beforeAcc.state !== "ready") {
        beforeEligible = false;
      }
    }
    if (beforeEligible) {
      this.saveStep(op, "committed");
    } else {
      if (!op.error) op.error = "before_account_not_eligible";
      this.saveStep(op, "waiting");
      realm.pending_operation_id = null;
      this.repository.saveRealm(realm);
    }
  }

  beginShutdown(): void {
    this.closing = true;
    this.activeAbort?.abort();
    this.backgroundProbeAbort?.abort();
    for (const refresh of this.quotaRefreshes.values()) refresh.abort.abort();
  }

  async close(): Promise<void> {
    this.beginShutdown();
    for (const realmId of this.ownedRealms) {
      // Closing the controller stops its own jobs; ordinary stop() deliberately does not.
      const processes = await this.processHost.listManagedProcesses(realmId);
      for (const process of processes)
        await this.processHost.stopProcess(process.pid, "account_switch");
      if (
        processes.length &&
        !(await this.processHost.confirmProcessesStopped(
          processes.map((p) => p.pid),
          30_000,
        ))
      )
        throw new AccountServiceError("managed_processes_not_stopped");
    }
    await Promise.allSettled([...this.quotaRefreshes.values()].map(refresh => refresh.pending));
    await this.coordinator.enqueue(async () => {});
    for (const realmId of this.ownedRealms) {
      const realm = this.repository.getRealm(realmId);
      if (realm && !realm.desired_enabled && realm.pending_operation_id) {
        await this.reconciler.reconcileStartup(realmId);
        const cleaned = this.repository.getRealm(realmId)!;
        if (cleaned.pending_operation_id || cleaned.phase === "blocked")
          throw new AccountServiceError("account_cleanup_incomplete");
        cleaned.service_state = "stopped";
        cleaned.last_error = undefined;
        cleaned.revision++;
        this.repository.saveRealm(cleaned);
      }
    }
    if (this.domainLockRelease) {
      await this.domainLockRelease();
      this.domainLockRelease = undefined;
    }
    this.ownedRealms.clear();
  }

  // 暴露给外部获取子服务的 getter
  getRepository(): AgyAccountRepository {
    return this.repository;
  }
  getEnrollmentService(): AgyEnrollmentService {
    return this.enrollmentService;
  }
  getAuthHost(): AuthHostPort {
    return this.authHost;
  }
  getMaintenanceService(): AgyMaintenanceService {
    return this.maintenanceService;
  }
}
