// The GATE-1 fixture registry (spec section 5): the EXPLICIT inventory of the
// normative fixture table F1–F49. The runner (`run.ts`) imports this module and
// requires exactly one passing result per id over the required set; the thin
// `bun:test` wrapper iterates the same list. Nothing here is discovered by a glob
// or directory scan — every fixture is named explicitly, so a missing, duplicate,
// extra or skipped row is a static, detectable fault.

import type { Fixture, SubjectId } from "./_fixture.ts";
import { SUBJECTS } from "./_fixture.ts";
import { f1, f13, f14, f32, f33, f34, f38 } from "./metadata-phase.ts";
import { f2, f3, f4, f6, f11, f40, f46 } from "./agent-output.ts";
import { f5, f15, f36 } from "./parallel.ts";
import { f16, f17, f18, f37 } from "./pipeline.ts";
import { f10, f19, f20 } from "./limits.ts";
import { f9 } from "./args.ts";
import { f8, f35 } from "./nondeterminism.ts";
import { f25, f26, f27, f28, f29, f39 } from "./budget-deadline.ts";
import { f7, f23, f24 } from "./model-effort.ts";
import { f21, f22 } from "./child-workflow.ts";
import { f41, f45, f47, f48, f49 } from "./recovery-isolation.ts";
import { f12, f30, f31, f43, f44 } from "./replay-logging.ts";
import { f42 } from "./isolation.ts";

/** The explicit list of every fixture module, in id order. */
export const FIXTURES: readonly Fixture[] = [
  // 5.A — Metadata and phase
  f1,
  f13,
  f14,
  f32,
  f33,
  f34,
  f38,
  // 5.B — Agent calls and structured output
  f2,
  f3,
  f4,
  f6,
  f11,
  f40,
  f46,
  // 5.C — Parallel groups
  f5,
  f15,
  f36,
  // 5.D — Pipelines
  f16,
  f17,
  f18,
  f37,
  // 5.E — Independent limits
  f10,
  f19,
  f20,
  // 5.G — Args
  f9,
  // 5.H — Nondeterminism
  f8,
  f35,
  // 5.F — Child workflows
  f21,
  f22,
  // 5.I — Model and effort inheritance
  f7,
  f23,
  f24,
  // 5.J — Budget and deadlines
  f25,
  f26,
  f27,
  f28,
  f29,
  f39,
  // 5.K — Replay and logging
  f12,
  f30,
  f31,
  f43,
  f44,
  // 5.L — Recovery, writer verification, isolation and approval
  f41,
  f42,
  f45,
  f47,
  f48,
  f49,
];

/** The required id set is exactly F1..F49 (spec section 15 — GATE-1). */
export const REQUIRED_IDS: readonly string[] = Array.from({ length: 49 }, (_, i) => `F${i + 1}`);

export { SUBJECTS };
export type { Fixture, SubjectId };
