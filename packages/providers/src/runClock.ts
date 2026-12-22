/**
 * Pauses a run's timeout while the agent waits for the person (a browser hand-over, say). The
 * clock is held while at least one hold is open; each hold's release counts once.
 */
export class RunClock {
  private holds = 0;
  private readonly listeners = new Set<() => void>();

  get held(): boolean {
    return this.holds > 0;
  }

  hold(): () => void {
    let open = true;
    this.change(1);
    return () => {
      if (!open) return;
      open = false;
      this.change(-1);
    };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private change(by: 1 | -1): void {
    const was = this.held;
    this.holds += by;
    if (was !== this.held) for (const listener of [...this.listeners]) listener();
  }
}
