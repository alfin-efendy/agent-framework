// The exit-gate command line (plan phase-1-wave-6-7 section 7, W7-GATE deliverable 5).
//
// `bun run gate` accepts:
//   --phase 0|1             which exit gate runs (default 1: GATE-1..GATE-3);
//   --linux-evidence <file> the Linux GATE-1 fixture evidence of the same revision
//                           (Phase 1, initial pass only);
//   --finalize <candidate>  the second pass of the Phase-1 sign-off: re-verify the
//                           unsigned candidate and consume the review (Phase 1 only);
//   --review <file>         the review: the Phase-0 handoff record, or the Phase-1
//                           trusted review receipt (Phase 1: only with --finalize);
//   --report <file>         where the signed gate-report.json is written (Phase 0, or
//                           Phase 1 with --finalize).
// Each flag also takes the `--flag=value` form. An unknown flag, a positional
// argument, a repeated flag, a missing value or a flag outside its phase/pass is a
// usage error (the caller exits 2): a mistyped flag can never silently change what
// the gate verifies.

/** The exit gate a run selects. */
export type GatePhase = 0 | 1;

/** The parsed command line. */
export interface GateArgs {
  readonly phase: GatePhase;
  /** `--review`: the review file (Phase 0 handoff, or the Phase-1 receipt at finalize). */
  readonly review?: string;
  /** `--finalize`: the unsigned Phase-1 candidate to finalize. */
  readonly finalize?: string;
  /** `--linux-evidence`: the Linux GATE-1 evidence file. */
  readonly linuxEvidence?: string;
  /** `--report`: the output path of the signed gate report. */
  readonly report?: string;
}

/** A usage error: the command line cannot be honoured as written. */
export class GateArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateArgsError";
  }
}

const VALUE_FLAGS = {
  "--phase": "phase",
  "--review": "review",
  "--finalize": "finalize",
  "--linux-evidence": "linuxEvidence",
  "--report": "report",
} as const;
type FlagName = keyof typeof VALUE_FLAGS;
type FieldName = (typeof VALUE_FLAGS)[FlagName];

function isFlag(token: string): token is FlagName {
  return Object.hasOwn(VALUE_FLAGS, token);
}

/** Parse the gate command line strictly (throws `GateArgsError`). */
export function parseGateArgs(argv: readonly string[]): GateArgs {
  const raw = new Map<FieldName, string>();
  const take = (flag: FlagName, value: string | undefined) => {
    const field = VALUE_FLAGS[flag];
    if (raw.has(field)) throw new GateArgsError(`${flag} is given more than once`);
    if (value === undefined || value.trim() === "" || (value.startsWith("--") && isFlag(value.split("=")[0]!))) {
      throw new GateArgsError(`${flag} needs a value`);
    }
    raw.set(field, value.trim());
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    const eq = token.indexOf("=");
    const name = eq > 0 ? token.slice(0, eq) : token;
    if (!isFlag(name)) {
      throw new GateArgsError(token.startsWith("-") ? `unknown flag ${name}` : `unexpected argument ${JSON.stringify(token)}`);
    }
    if (eq > 0) take(name, token.slice(eq + 1));
    else take(name, argv[++i]);
  }

  const phaseText = raw.get("phase") ?? "1";
  if (phaseText !== "0" && phaseText !== "1") throw new GateArgsError(`--phase must be 0 or 1, not ${JSON.stringify(phaseText)}`);
  const phase: GatePhase = phaseText === "0" ? 0 : 1;
  const finalize = raw.get("finalize");
  const review = raw.get("review");
  const linuxEvidence = raw.get("linuxEvidence");
  const report = raw.get("report");

  if (phase === 0) {
    if (finalize !== undefined) throw new GateArgsError("--finalize is the Phase-1 sign-off; the Phase-0 gate signs in one pass");
    if (linuxEvidence !== undefined) throw new GateArgsError("--linux-evidence is Phase-1 GATE-1 evidence; the Phase-0 gate takes none");
  } else if (finalize === undefined) {
    if (review !== undefined) throw new GateArgsError("the Phase-1 review is consumed only at --finalize <candidate> (the initial pass writes the unsigned candidate)");
    if (report !== undefined) throw new GateArgsError("--report names the signed report, which only --finalize writes in Phase 1");
  } else if (linuxEvidence !== undefined) {
    throw new GateArgsError("--finalize re-runs no gate: the Linux evidence is already bound into the candidate");
  }

  return {
    phase,
    ...(review !== undefined ? { review } : {}),
    ...(finalize !== undefined ? { finalize } : {}),
    ...(linuxEvidence !== undefined ? { linuxEvidence } : {}),
    ...(report !== undefined ? { report } : {}),
  };
}
