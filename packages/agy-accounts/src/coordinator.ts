export class AgyDomainCoordinator {
  private running = false;
  private foreground: Array<() => Promise<void>> = [];
  private interactive: Array<() => Promise<void>> = [];
  private background: Array<() => Promise<void>> = [];
  private preemptRunning?: () => void;

  isBusy(): boolean {
    return this.running || this.interactive.length + this.foreground.length + this.background.length > 0;
  }

  enqueue<T>(task: () => Promise<T>, priority: "interactive" | "foreground" | "background" = "foreground",
    options?: { signal: AbortSignal; onPreempt: () => void }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      options?.signal.throwIfAborted();
      const queued = async () => {
        options?.signal.removeEventListener("abort", cancelQueued);
        this.preemptRunning = options?.onPreempt;
        try { resolve(await task()); } catch (error) { reject(error); }
        finally { this.preemptRunning = undefined; }
      };
      const cancelQueued = () => {
        const index = this[priority].indexOf(queued);
        if (index !== -1) {
          this[priority].splice(index, 1);
          reject(options?.signal.reason);
        }
      };
      options?.signal.addEventListener("abort", cancelQueued, { once: true });
      this[priority].push(queued);
      if (priority !== "background") this.preemptRunning?.();
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let next: (() => Promise<void>) | undefined;
      while ((next = this.interactive.shift() ?? this.foreground.shift() ?? this.background.shift())) await next();
    } finally { this.running = false; }
  }
}
