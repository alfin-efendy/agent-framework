// The per-target emitter framework. An emitter turns the one validated plugin
// model into a target's install-root files plus a declaration of its four
// loader-contract pieces (spec 5.2: the selected manifest, the MCP declaration,
// one hook, the catalog). New targets register an emitter; the framework does
// not change (spec 5.1 "accepts an emitter registration").

import type { Catalog } from "@afw/schemas";
import type { PluginSource } from "./source.ts";
import { BuildError } from "./errors.ts";

/** One generated file, addressed by a POSIX-relative path within the target root. */
export interface GeneratedFile {
  /** Relative path within the target root, POSIX separators, no leading slash. */
  path: string;
  /** File contents (text, LF). Phase 0 generates only text files. */
  contents: string;
}

/** The selected manifest the host loads, carrying the distinguishable token. */
export interface SelectedManifestContract {
  /** In-target path of the selected manifest. */
  path: string;
  /** The distinguishable, non-secret token a precedence test observes. */
  token: string;
}

/** The generated MCP declaration; always a stdio server with a single-token launch. */
export interface McpDeclarationContract {
  /** In-target path of the MCP declaration. */
  path: string;
  /** Transport is stdio for every Phase 0 row. */
  transport: "stdio";
  /** The declared server id. */
  serverId: string;
  /** The single-token launch command (no shell text, no spaces). */
  command: string;
  /** The launch arguments. */
  args: string[];
}

/** The one generated hook and the event it enforces. */
export interface HookContract {
  /** In-target path of the generated hook file. */
  path: string;
  /** The event the hook binds to. */
  event: string;
  /** The shared handler id. */
  handler: string;
}

/** The four loader-contract pieces every target carries (spec 5.2). */
export interface LoaderContract {
  selectedManifest: SelectedManifestContract;
  mcpDeclaration: McpDeclarationContract;
  hook: HookContract;
  /** In-target path of the catalog. */
  catalog: string;
}

/** Everything an emitter is handed to produce its target. */
export interface EmitterContext {
  src: PluginSource;
  catalog: Catalog;
  /** The canonical catalog bytes written to `catalog.json`. */
  catalogBytes: string;
}

/** What an emitter returns: the target's files and its loader-contract declaration. */
export interface EmitResult {
  files: GeneratedFile[];
  contract: LoaderContract;
}

/** A per-target emitter. `id` is the target directory name under the output root. */
export interface Emitter {
  /** Stable target id, e.g. `portable` or `opencode` (a host-legal name). */
  readonly id: string;
  emit(ctx: EmitterContext): EmitResult;
}

/**
 * The emitter registry. Later-phase targets register here without any change to
 * the generator; ids are unique and resolution is by id.
 */
export class EmitterRegistry {
  private readonly byId = new Map<string, Emitter>();

  /** Register an emitter. Throws on a duplicate id. */
  register(emitter: Emitter): this {
    if (this.byId.has(emitter.id)) {
      throw new BuildError("emitter-duplicate", `emitter "${emitter.id}" is already registered`);
    }
    this.byId.set(emitter.id, emitter);
    return this;
  }

  /** Whether an emitter with this id is registered. */
  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** Resolve an emitter by id, raising a BuildError when it is unknown. */
  get(id: string): Emitter {
    const emitter = this.byId.get(id);
    if (!emitter) {
      throw new BuildError(
        "emitter-unknown",
        `no emitter "${id}"; registered: ${this.ids().join(", ") || "(none)"}`,
      );
    }
    return emitter;
  }

  /** The registered ids, sorted, so iteration order is deterministic. */
  ids(): string[] {
    return [...this.byId.keys()].sort();
  }

  /** The registered emitters, in sorted-id order. */
  all(): Emitter[] {
    return this.ids().map((id) => this.byId.get(id)!);
  }
}
