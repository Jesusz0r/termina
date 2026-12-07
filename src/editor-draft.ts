import type { ProjectWorkspaceRef } from "../shared/types";

interface DraftBindings {
  checkpoint(token: string, revision: number, content: string | null, owner: ProjectWorkspaceRef): Promise<{ ok: boolean; error?: string }>;
  status(state: "pending" | "saved" | "failed", error?: string): void;
}

type DraftContent = string | null | (() => string);

/** Keep at most one submitted copy and one latest edit, not a queue of full models. */
export class EditorDraftCheckpoint {
  private pending: { revision: number; content: DraftContent } | null = null;
  private running: Promise<void> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private failed = false;

  constructor(
    readonly token: string,
    private revision: number,
    private owner: ProjectWorkspaceRef,
    private bindings: DraftBindings,
    private readonly debounceMs = 0,
  ) {}

  update(content: DraftContent): void {
    this.pending = { revision: ++this.revision, content };
    this.bindings.status("pending");
    if (this.debounceMs > 0 && content !== null) {
      if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        if (!this.running) this.running = this.drain();
      }, this.debounceMs);
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (!this.running) this.running = Promise.resolve().then(() => this.drain());
  }

  private async drain(): Promise<void> {
    while (this.pending) {
      const copy = this.pending;
      this.pending = null;
      try {
        const result = await this.bindings.checkpoint(
          this.token,
          copy.revision,
          typeof copy.content === "function" ? copy.content() : copy.content,
          this.owner,
        );
        if (!result.ok) throw new Error(result.error ?? "recovery copy could not be saved");
        this.failed = false;
        if (copy.revision === this.revision) this.bindings.status("saved");
      } catch (error) {
        this.failed = true;
        this.bindings.status("failed", error instanceof Error ? error.message : String(error));
      }
    }
    this.running = null;
  }

  async flush(): Promise<boolean> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pending && !this.running) this.running = this.drain();
    while (this.running) await this.running;
    return !this.failed;
  }
}
