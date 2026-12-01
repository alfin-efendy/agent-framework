// Deterministic terminal rendering of the progress card (spec section 9.1/9.2).
//
// The runtime renders progress (the `ProgressCard`) and harnesses relay it
// verbatim; no model composes status text (program design 4.10, house style).
// This module is the CLI's DISPLAY of that already-rendered card: a single
// deterministic function from the card the supervisor produced (received over
// IPC, or read through `status`) to terminal lines. It invents no status text
// and uses only the closed action vocabulary already present on each task line,
// so the live tree `afw watch`/`afw status` shows is a faithful projection of the
// card — never a re-authored one.

import type { ProgressCard } from "@afw/schemas";

/** The budget projection carried on a card (the schema leaves the body open). */
interface CardBudget {
  readonly mode?: string;
  readonly total?: number | null;
  readonly spent?: number;
  readonly remaining?: number | null;
  readonly reserved?: number;
  readonly fault?: string;
}

function budgetLine(budget: ProgressCard["budget"]): string {
  if (budget === null) return "budget: n/a (standalone)";
  const b = budget as CardBudget;
  const total = b.total === null || b.total === undefined ? "unbounded" : String(b.total);
  const parts = [`budget[${b.mode ?? "?"}]: spent ${b.spent ?? 0}/${total}`];
  if (b.reserved !== undefined) parts.push(`reserved ${b.reserved}`);
  if (b.fault) parts.push(`fault ${b.fault}`);
  return parts.join(" · ");
}

function planLines(plan: NonNullable<ProgressCard["plan"]>): string[] {
  const lines = ["  plan:"];
  for (const phase of plan.phases) {
    const state = phase.state ? `[${phase.state}] ` : "";
    lines.push(`    - ${state}${phase.name} (${phase.stagesRemaining} stage(s) remaining)`);
  }
  return lines;
}

function pendingLines(pending: NonNullable<ProgressCard["pendingItem"]>): string[] {
  const subject = pending.kind === "needs-input" ? pending.question : pending.gateId;
  return [
    `  pending ${pending.kind}: op ${pending.opId} @ rev ${pending.revision}`,
    `    ${pending.kind === "needs-input" ? "question" : "gate"}: ${subject}`,
  ];
}

/**
 * Format a progress card as a stable, line-oriented live tree. The output is a
 * pure function of the card, so `afw watch` repaints deterministically and tests
 * assert on exact lines.
 */
export function formatProgressCard(card: ProgressCard): string {
  const lines: string[] = [];
  lines.push(`run ${card.runId} — ${card.entrypoint}`);
  lines.push(`  stages remaining: ${card.stagesRemaining} · blocked: ${card.blockedCount}`);
  lines.push(`  ${budgetLine(card.budget)}`);
  if (card.standaloneLedger) {
    const l = card.standaloneLedger;
    const total = l.total === null ? "unbounded" : String(l.total);
    const remaining = l.remaining === null ? "unbounded" : String(l.remaining);
    lines.push(`  standalone ledger: spent ${l.spent}/${total} (remaining ${remaining})`);
  }
  if (card.plan) lines.push(...planLines(card.plan));
  if (card.pendingItem) lines.push(...pendingLines(card.pendingItem));
  if (card.tasks.length === 0) {
    lines.push("  tasks: (none active)");
  } else {
    lines.push("  tasks:");
    for (const task of card.tasks) {
      lines.push(
        `    - [${task.state}] ${task.harness} ${task.model}/${task.effort}` +
          ` ${task.elapsedMs}ms — ${task.currentAction}`,
      );
    }
  }
  if (card.worktrees.length > 0) {
    lines.push(`  worktrees: ${card.worktrees.length} active`);
  }
  return lines.join("\n");
}
