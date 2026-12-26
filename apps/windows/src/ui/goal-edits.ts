/** Enter and blur submit one edit. Later edits must check the shared goal after
 * the previous save settles. Its result belongs only to the draft that sent it. */
export class GoalEdits {
  private revision = 0;
  private failedRevision?: number;
  private pending?: { revision: number; work: Promise<void> };

  changed() { this.revision++; }

  save(trigger: "enter" | "blur", write: () => void | Promise<void>, saved: () => void, failed: (error: unknown) => void) {
    const revision = this.revision, previous = this.pending;
    if (previous?.revision === revision) return previous.work;
    // Leaving the field must not retry a refused or unconfirmed save.
    if (trigger === "blur" && this.failedRevision === revision) return Promise.resolve();
    const work = Promise.resolve(previous?.work).then(async () => {
      if (revision !== this.revision) return;
      try {
        await write();
        if (revision === this.revision) {
          this.failedRevision = undefined;
          saved();
        }
      } catch (error) {
        if (revision === this.revision) {
          this.failedRevision = revision;
          failed(error);
        }
      }
    }).finally(() => {
      if (this.pending?.revision === revision) this.pending = undefined;
    });
    this.pending = { revision, work };
    return work;
  }
}
