import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { ProcessManager, type ManagedProcess } from "./manager.js";
import type { OwnedLoginJobPort } from "../../agy-accounts/src/ports.js";
import type { InteractiveLoginJobPort } from "../../agy-accounts/src/login.js";
import type { AgyAuxiliaryLease } from "../../contracts/src/agy-account.js";

export class ProcessStopUnconfirmedError extends Error {
  readonly code = "PROCESS_STOP_UNCONFIRMED";
  constructor(readonly jobId: string) {
    super(`Process stop unconfirmed: ${jobId}`);
    this.name = "ProcessStopUnconfirmedError";
  }
}
export interface AuxJobOptions {
  executable: string;
  args: string[];
  lease: AgyAuxiliaryLease;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  onStarted?: () => void;
  onExited?: () => void;
  signal?: AbortSignal;
}
export class AgyAccountJobRunner
  implements OwnedLoginJobPort, InteractiveLoginJobPort
{
  constructor(
    private agyExecutable = "agy",
    private processes = new ProcessManager(),
  ) {}
  private async create(
    executable: string,
    args: string[],
    interactive: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
    keepAliveOnDetach = false,
    startupTimeoutMs?: number,
  ) {
    signal?.throwIfAborted();
    const cwd = await mkdtemp(
      join(tmpdir(), interactive ? "devflow-agy-login-" : "devflow-agy-aux-"),
    );
    let process: ManagedProcess;
    try {
      signal?.throwIfAborted();
      process = this.processes.start({
        id: `agy_${randomUUID()}`,
        executable,
        args,
        cwd,
        // Use a manual code prompt if auth fails, while keeping the local keyring.
        env: interactive ? {} : { ANTIGRAVITY_REMOTE_OOB_AUTH: "1" },
        timeout_ms: timeoutMs,
        ...(startupTimeoutMs !== undefined ? { startup_timeout_ms: startupTimeoutMs } : {}),
        interactive,
        ...(keepAliveOnDetach ? { keep_alive_on_detach: true } : {}),
      });
    } catch (error) {
      await rm(cwd, { recursive: true, force: true });
      throw error;
    }
    const abort = () => {
      void process.stop().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const completion = process.completion.catch(async (error): Promise<Awaited<ManagedProcess["completion"]>> => {
      if (interactive || error?.code !== "PROCESS_STOP_UNCONFIRMED") throw error;
      // The first cleanup can time out just before the launcher closes its pipes.
      // Join that cleanup before retrying the same managed job, never a bare PID.
      const reason = process.termination_reason;
      await new Promise<void>(resolve => setImmediate(resolve));
      const stopped = await this.processes.stop(process.id, reason ?? "manual").catch(() => undefined);
      if (stopped?.status === "confirmed_exited" || stopped?.status === "confirmed_not_started")
        return { code: -1, termination_reason: reason ?? "manual" };
      throw Object.assign(error, { probeJob: { id: process.id, attempt_id: process.identity?.attempt_id } });
    }).finally(async () => {
      signal?.removeEventListener("abort", abort);
      if (
        (await this.processes.observe(process.id)).state === "confirmed_exited"
      ) {
        await rm(cwd, {
          recursive: true,
          force: true,
          maxRetries: 6,
          retryDelay: 50,
        }).catch(() => {});
      }
    });
    void completion.catch(() => {});
    return { process, completion, detachAbort: () => signal?.removeEventListener("abort", abort) };
  }
  async startLoginJob(options: {
    realmId: string;
    operationId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) {
    const { process, completion } = await this.create(
      this.agyExecutable,
      ["login"],
      true,
      options.timeoutMs ?? 900000,
      options.signal,
    );
    const result = completion.then((value) => ({
      success:
        value.code === 0 &&
        !value.termination_reason &&
        !options.signal?.aborted,
      ...(value.code !== 0 ||
      value.termination_reason ||
      options.signal?.aborted
        ? { error: value.termination_reason ?? "login_failed" }
        : {}),
    }));
    void result.catch(() => {});
    return {
      jobId: process.id,
      waitForCompletion: () => result,
      cancel: async () => {
        const stopped = await this.processes.stop(process.id);
        if (
          stopped.status !== "confirmed_exited" &&
          stopped.status !== "confirmed_not_started"
        )
          throw new ProcessStopUnconfirmedError(process.id);
      },
    };
  }
  async runAuxiliaryProbe(
    options: AuxJobOptions,
  ): Promise<{ code: number | null; stdout: string; stderr: string; termination_reason?: string }> {
    if (!options.lease?.lease_id || !options.lease.operation_id)
      throw new Error("invalid_auxiliary_lease");
    const { process, completion } = await this.create(
      options.executable,
      options.args,
      false,
      options.timeoutMs ?? 30000,
      options.signal,
      false,
      options.startupTimeoutMs,
    );
    if (options.onStarted) void process.ready.then(options.onStarted).catch(() => {});
    if (options.onExited) void completion.finally(async () => {
      if ((await this.processes.observe(process.id)).state === "confirmed_exited") options.onExited?.();
    }).catch(() => {});
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    let size = 0,
      overflow = false,
      authenticationRequired = false;
    const collect = (chunks: Buffer[]) => {
      let tail = "";
      return (value: Buffer) => {
        size += value.length;
        if (size > 1024 * 1024) {
          overflow = true;
          void process.stop().catch(() => {});
          return;
        }
        chunks.push(value);
        const text = tail + value.toString("utf8");
        if (!authenticationRequired && /(?:^|\r?\n)(?:Error:\s*)?Authentication required\./i.test(text)) {
          authenticationRequired = true;
          void process.stop().catch(() => {});
        }
        tail = text.slice(-96);
      };
    };
    process.on("stdout", collect(stdout));
    process.on("stderr", collect(stderr));
    const result = await completion;
    if (overflow) throw new Error("AGY_PROBE_OUTPUT_LIMIT");
    options.signal?.throwIfAborted();
    if (authenticationRequired)
      throw Object.assign(new Error("authentication_required"), { code: "authentication_required" });
    return {
      code:
        options.signal?.aborted || result.termination_reason ? -1 : result.code,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      ...(result.termination_reason ? { termination_reason: result.termination_reason } : {}),
    };
  }
  async start(input: {
    executable: string;
    args: readonly string[];
    signal: AbortSignal;
    keepSessionOnSuccess?: boolean;
    saveBeforeDetach?: () => Promise<void>;
    checkCredentialReady?: () => Promise<{
      status: "waiting" | "ready" | "mismatch";
      error?: string;
    }>;
  }): Promise<{
    exit_code: number | null;
    fully_stopped: boolean;
    session_kept?: boolean;
    error?: string;
  }> {
    const { process, completion, detachAbort } = await this.create(
      input.executable,
      [...input.args],
      true,
      900000,
      input.signal,
      Boolean(input.keepSessionOnSuccess && input.saveBeforeDetach),
    );
    const credAbort = new AbortController();
    const onInputAbort = () => credAbort.abort();
    input.signal.addEventListener("abort", onInputAbort, { once: true });
    if (input.signal.aborted) credAbort.abort();

    const pollCredential = async (): Promise<
      | { kind: "cred"; status: "ready" | "mismatch"; error?: string }
      | { kind: "aborted" }
    > => {
      if (!input.checkCredentialReady) {
        return new Promise((resolve) => {
          credAbort.signal.addEventListener(
            "abort",
            () => resolve({ kind: "aborted" }),
            { once: true },
          );
        });
      }
      try {
        await process.ready;
      } catch {
        return { kind: "aborted" };
      }
      while (!credAbort.signal.aborted) {
        await wait(300, undefined, { signal: credAbort.signal }).catch(() => {});
        if (credAbort.signal.aborted) break;
        try {
          const check = await input.checkCredentialReady();
          if (check.status === "ready" || check.status === "mismatch") {
            return { kind: "cred", status: check.status, error: check.error };
          }
        } catch {
          // Ignore transient read error while login window is active.
        }
      }
      return { kind: "aborted" };
    };

    try {
      if (!input.checkCredentialReady) {
        const result = await completion;
        return {
          exit_code:
            input.signal.aborted || result.termination_reason ? -1 : result.code,
          fully_stopped: true,
        };
      }

      const raceResult = await Promise.race([
        completion.then((value) => ({ kind: "exit" as const, value })),
        pollCredential(),
      ]);

      if (raceResult.kind === "cred") {
        if (raceResult.status === "mismatch") {
          await process.stop("manual").catch(() => {});
          const stopped =
            (await this.processes.observe(process.id)).state === "confirmed_exited";
          return {
            exit_code: -1,
            fully_stopped: stopped,
            error: raceResult.error ?? "account_identity_mismatch",
          };
        }
        if (input.keepSessionOnSuccess && input.saveBeforeDetach && process.detach) {
          try {
            input.signal.throwIfAborted();
            await input.saveBeforeDetach();
            if (!(await process.detach())) {
              await completion;
              return { exit_code: 0, fully_stopped: true };
            }
          } catch (error) {
            await process.stop("manual").catch(() => {});
            return {
              exit_code: -1,
              fully_stopped: (await this.processes.observe(process.id)).state === "confirmed_exited",
              error: error instanceof Error ? error.message : "enrollment_failed",
            };
          }
          detachAbort();
          return {
            exit_code: 0,
            fully_stopped: false,
            session_kept: true,
          };
        }
        await process.stop("manual").catch(() => {});
        const stopped =
          (await this.processes.observe(process.id)).state === "confirmed_exited";
        if (!stopped) {
          return {
            exit_code: -1,
            fully_stopped: false,
            error: "login_stop_unconfirmed",
          };
        }
        return { exit_code: 0, fully_stopped: true };
      }

      if (raceResult.kind === "exit") {
        credAbort.abort();
        const result = raceResult.value;
        if (!input.signal.aborted && !result.termination_reason) {
          try {
            const finalCheck = await input.checkCredentialReady();
            if (finalCheck.status === "ready") {
              return { exit_code: 0, fully_stopped: true };
            }
            if (finalCheck.status === "mismatch") {
              return {
                exit_code: -1,
                fully_stopped: true,
                error: finalCheck.error ?? "account_identity_mismatch",
              };
            }
          } catch {}
        }
        return {
          exit_code:
            input.signal.aborted || result.termination_reason ? -1 : result.code,
          fully_stopped: true,
        };
      }

      await process.stop("manual").catch(() => {});
      return {
        exit_code: -1,
        fully_stopped:
          (await this.processes.observe(process.id)).state === "confirmed_exited",
      };
    } catch {
      return {
        exit_code: -1,
        fully_stopped:
          (await this.processes.observe(process.id)).state ===
          "confirmed_exited",
      };
    } finally {
      credAbort.abort();
      input.signal.removeEventListener("abort", onInputAbort);
    }
  }
  close() {
    return this.processes.close();
  }
}
