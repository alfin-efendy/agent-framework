// `afw watch` — the live tree with authority-bound controls (spec section 9.1/9.3).
//
// A separate terminal shows the same tree live, repainted from each progress card
// the supervisor renders (relayed verbatim — no model composes status text). Its
// controls are bound to the run authority: knowing a run id is not authority over
// it. `stop-run`, `Answer` and `Approve` invoke the supervisor's authenticated
// operations; each requires the run capability, and `Answer`/`Approve`
// additionally a separate trusted interactive human identity bound to this
// connection (section 9.3). The receiver enforces both and binds a decision to the
// human, run, pending question/gate, operation and exact revision; the client only
// presents what it holds.
//
// `skip-agent` and `open-transcript` are listed in section 9.1 but have no
// operation in the Phase-1 frozen IPC control set (`run | create-child | status |
// result | stop | resume | answer | approve`). They are surfaced honestly as
// unavailable with their exact prerequisite rather than faked: the per-agent skip
// and the authenticated transcript-read decision operations are owned by the
// supervisor daemon (W4-SUP) and are not expressible on this channel yet.

import type { ProgressCard } from "@afw/schemas";
import { formatProgressCard } from "./progress-view.ts";
import type { SupervisorClient } from "./supervisor-client.ts";

/** A control a human invokes in `afw watch <id>`. */
export type WatchControl =
  | { readonly kind: "stop-run" }
  | { readonly kind: "skip-agent"; readonly opId: string }
  | { readonly kind: "open-transcript"; readonly opId?: string }
  | { readonly kind: "answer"; readonly opId: string; readonly revision: string; readonly answer: unknown }
  | {
      readonly kind: "approve";
      readonly opId: string;
      readonly revision: string;
      readonly decision: "approve" | "deny";
    };

/** The prerequisite for a control with no Phase-1 IPC operation (honest defer). */
export const WATCH_DEFERRED_PREREQUISITE =
  "requires a supervisor decision operation not in the Phase-1 IPC control channel " +
  "(owned by the supervisor daemon, W4-SUP); it will still require the run capability " +
  "and a trusted interactive human";

/** Drives the watch controls against the detached supervisor over IPC. */
export class WatchController {
  private readonly client: SupervisorClient;
  private readonly runId: string;
  private readonly humanIdentity: string | undefined;
  private readonly write: (line: string) => void;

  constructor(opts: {
    readonly client: SupervisorClient;
    readonly runId: string;
    readonly humanIdentity?: string;
    readonly write: (line: string) => void;
  }) {
    this.client = opts.client;
    this.runId = opts.runId;
    this.humanIdentity = opts.humanIdentity;
    this.write = opts.write;
  }

  /** Repaint the live tree from one card the supervisor rendered. */
  renderCard(card: ProgressCard): void {
    this.write(formatProgressCard(card));
  }

  /**
   * Invoke one control. `stop-run`/`Answer`/`Approve` reach the authenticated
   * operations; `skip-agent`/`open-transcript` are reported unavailable with their
   * exact prerequisite (never faked). Returns true when the control acted.
   */
  async dispatch(control: WatchControl): Promise<boolean> {
    switch (control.kind) {
      case "stop-run": {
        const { stopped } = await this.client.stop(this.runId);
        this.write(`watch: stop-run ${this.runId}: ${stopped ? "stopped" : "not running"}`);
        return true;
      }
      case "answer": {
        const human = this.requireHuman("Answer");
        const outcome = await this.client.answer(
          { runId: this.runId, opId: control.opId, revision: control.revision, answer: control.answer },
          human,
        );
        this.write(`watch: answered op ${outcome.opId}: ${outcome.outcome}`);
        return true;
      }
      case "approve": {
        const human = this.requireHuman("Approve");
        const outcome = await this.client.approve(
          { runId: this.runId, opId: control.opId, revision: control.revision, decision: control.decision },
          human,
        );
        this.write(`watch: ${control.decision} op ${outcome.opId}: ${outcome.outcome}`);
        return true;
      }
      case "skip-agent":
      case "open-transcript": {
        this.write(`watch: ${control.kind} unavailable — ${WATCH_DEFERRED_PREREQUISITE}`);
        return false;
      }
    }
  }

  private requireHuman(control: string): string {
    const human = this.humanIdentity?.trim();
    if (!human) {
      throw new Error(
        `${control} requires a trusted interactive human identity bound to this connection; the control is refused`,
      );
    }
    return human;
  }
}
