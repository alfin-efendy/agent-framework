// The run-tree membership the admission authority consults at every admission
// (spec 6.6).
//
// The admission authority is atomic across a run tree: a parent and its one
// child level share the per-tree agent cap (`PER_TREE_AGENT_CAP`), the abort
// signal and the budget balance, so a fan-out can neither admit a 1,001st agent
// nor start queued work once the parent stops. The authority asks this topology,
// per admission, which admission identity a run belongs to, which run tree it
// sits in, and whether that tree has been stopped. The scheduler registers a run
// as it opens, nests a child under its parent, and aborts a tree when its parent
// stops. A standalone run tree and a shared Workflow-compatible turn both use it;
// in Workflow-compatible mode `identity` is the stable shared turn identity.

import type { AdmissionOptions } from "../contracts/admission.ts";

type RunResolution = ReturnType<AdmissionOptions["resolveRun"]>;

function runId(value: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing run id");
  return value;
}

export class RunTopology {
  private readonly trees = new Map<string, string>();
  private readonly aborted = new Set<string>();

  constructor(readonly identity: string) {
    if (!identity.trim()) throw new Error("Missing budget identity");
  }

  /** Register a root run; its run-tree id defaults to the run id. */
  register(id: string, options: { treeId?: string } = {}): this {
    this.trees.set(runId(id), options.treeId ? runId(options.treeId) : runId(id));
    return this;
  }

  /** Register a child run sharing its parent's run tree (one nesting level). */
  child(id: string, parent: string): this {
    const treeId = this.trees.get(runId(parent));
    if (!treeId) throw new Error("Unknown parent run");
    this.trees.set(runId(id), treeId);
    return this;
  }

  /** Stop the run tree a run belongs to; its queued and new work is refused `aborted`. */
  abort(id: string): this {
    const treeId = this.trees.get(runId(id));
    if (!treeId) throw new Error("Unknown run");
    this.aborted.add(treeId);
    return this;
  }

  readonly resolveRun = (id: string): RunResolution => {
    const treeId = this.trees.get(runId(id));
    if (!treeId) throw new Error("Unknown run");
    return { identity: this.identity, treeId, aborted: this.aborted.has(treeId) };
  };
}
