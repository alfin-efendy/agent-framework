// An in-memory, single-owner admission store (spec 6.2, 6.4).
//
// The wave-1 `JournalAdmissionStore` persists the ordered observation log in the
// run journal and is the store the durable supervisor uses. For a standalone run
// tree and for the offline conformance suite, the budget ledger needs the same
// ordered, append-only, single-owner guarantees without a journal on disk. This
// store provides exactly that: it enforces the owner/budget binding on read and
// the contiguous order on append, and it can be seeded with recorded
// observations so a run replays its cached budget prefix before applying live
// work (fixtures F30, F44). It never mutates a caller's array: reads and the
// seed are deep-copied, and appends copy the observation in.

import type {
  AdmissionOptions, AdmissionStore, BudgetMode, BudgetObservation,
} from "../contracts/admission.ts";

export interface MemoryAdmissionStoreInit {
  readonly identity: string;
  readonly mode: BudgetMode;
  readonly total: number | null;
  /** Recorded observations to replay on open; copied in, never aliased. */
  readonly observations?: readonly BudgetObservation[];
}

export class MemoryAdmissionStore implements AdmissionStore {
  private readonly log: BudgetObservation[];

  constructor(private readonly binding: MemoryAdmissionStoreInit) {
    if (!binding.identity.trim()) throw new Error("Missing budget identity");
    this.log = (binding.observations ?? []).map(observation => structuredClone(observation));
  }

  read(binding: Pick<AdmissionOptions, "identity" | "mode" | "total">): readonly BudgetObservation[] {
    if (binding.identity !== this.binding.identity || binding.mode !== this.binding.mode ||
        binding.total !== this.binding.total) {
      throw new Error("Original admission owner or budget differs");
    }
    return this.log.map(observation => structuredClone(observation));
  }

  append(identity: string, expectedLength: number, observation: BudgetObservation): void {
    if (identity !== this.binding.identity || expectedLength !== this.log.length ||
        observation.order !== expectedLength) {
      throw new Error("Invalid budget append");
    }
    this.log.push(structuredClone(observation));
  }
}
