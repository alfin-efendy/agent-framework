import { mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import type { DispatchRequest } from "../../src/drivers/types.ts";

/** Launches only the original offline peer. No harness binary or inherited harness home is used. */
export class NativePeerLauncher {
  private readonly root = realpathSync(resolveWorkRoot().workRoot);
  readonly dir = mkdtempSync(join(this.root, "native-peer-"));
  readonly children: ReturnType<typeof Bun.spawn>[] = [];
  readonly schemaFiles: string[] = [];
  cancelCalls = 0;
  constructor(readonly scenario = "ok") {}

  async stage(_req: DispatchRequest, name: string, body: string): Promise<string> {
    const staging = mkdtempSync(join(this.dir, "attempt-"));
    const path = join(staging, basename(name));
    writeFileSync(path, body, {flag:"wx"});
    this.schemaFiles.push(path);
    return path;
  }

  async open(_req: DispatchRequest, command: string, args: readonly string[]) {
    const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./native-peer.ts", import.meta.url)),
      command, this.scenario, ...args], { cwd:this.dir, env:{}, stdin:"pipe", stdout:"pipe", stderr:"ignore" });
    this.children.push(child);
    return {
      stdout: child.stdout,
      stdin: {
        async write(bytes: Uint8Array) { child.stdin.write(bytes); await child.stdin.flush(); },
        async end() { await child.stdin.end(); },
      },
      exited: child.exited,
      cancel: async () => { this.cancelCalls++; child.kill(); await child.exited; },
    };
  }

  requests(): Record<string, any>[] {
    const path = join(this.dir,"requests.jsonl");
    return existsSync(path) ? readFileSync(path,"utf8").trim().split("\n").map(s=>JSON.parse(s)) : [];
  }

  async close() {
    for (const child of this.children) if (child.exitCode === null) child.kill();
    await Promise.all(this.children.map(c=>c.exited));
    const resolved = realpathSync(this.dir);
    if (dirname(resolved) !== this.root || !basename(resolved).startsWith("native-peer-")) throw new Error("Unexpected scratch directory");
    rmSync(resolved,{recursive:true});
  }
}
