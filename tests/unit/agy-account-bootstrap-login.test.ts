import { expect, it, vi } from "vitest";
import { bootstrapAccountService } from "../../apps/api/src/account-service-bootstrap.js";
import type { VerifiedLoginCommand } from "../../packages/agy-accounts/src/login.js";
import { Store } from "../../packages/store/src/store.js";

const { loginCommand } = vi.hoisted(() => ({ loginCommand: vi.fn() }));

vi.mock("../../packages/agy-accounts/src/login.js", async (importOriginal) => {
  const { AgyLoginLauncher } = await importOriginal<typeof import("../../packages/agy-accounts/src/login.js")>();
  return {
    AgyLoginLauncher: class extends AgyLoginLauncher {
      constructor(job: ConstructorParameters<typeof AgyLoginLauncher>[0], command: VerifiedLoginCommand) {
        super(job, command);
        loginCommand(command);
      }
    },
  };
});

vi.mock("../../packages/agy-accounts/src/auth-host.js", () => ({
  DevFlowAuthHost: class {
    async capabilities() { return { platform: process.platform }; }
    async close() {}
  },
}));

vi.mock("../../packages/process/src/manager.js", () => ({
  ProcessManager: class {
    start() {
      return { on() {}, completion: Promise.resolve({ code: 0 }) };
    }
    async close() {}
  },
}));

it("configures the production AGY login terminal without an initial prompt", async () => {
  const store = new Store(":memory:");
  try {
    const service = await bootstrapAccountService(store, { agyCliPath: process.execPath });
    try {
      expect(loginCommand).toHaveBeenCalledExactlyOnceWith({
        executable: expect.any(String),
        executable_fingerprint: expect.any(String),
        args: [],
      });
    } finally {
      await service.close();
    }
  } finally {
    store.close();
  }
});
