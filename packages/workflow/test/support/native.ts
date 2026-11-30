import type { NativeReply } from "../../src/drivers/native-driver.ts";
import type { DispatchRequest } from "../../src/drivers/types.ts";
import type { AgyAuth } from "../../src/drivers/agy-cli.ts";
import type { CodexMode } from "../../src/drivers/codex-exec.ts";

type Reply = (req: DispatchRequest) => NativeReply;

export class ScriptedClaudeTransport {
  readonly launch = "scripted" as const;
  readonly calls: { args: string[]; prompt: string }[] = [];
  constructor(private readonly reply: Reply) {}

  async run(args: readonly string[], req: DispatchRequest): Promise<NativeReply> {
    this.calls.push({ args: [...args], prompt: req.prompt });
    return this.reply(req);
  }
}

export class RecordingClaudeTransport extends ScriptedClaudeTransport {
  readonly available: boolean;
  constructor(opts: { available?: boolean; reply: Reply }) {
    super(opts.reply);
    this.available = opts.available ?? true;
  }
}

export class RecordingCodexTransport extends RecordingClaudeTransport {
  readonly mode: CodexMode;
  constructor(opts: { mode?: CodexMode; reply: Reply }) {
    super(opts);
    this.mode = opts.mode ?? "exec";
  }
}

export class RecordingAgyTransport extends RecordingClaudeTransport {
  readonly auth: AgyAuth;
  constructor(opts: { available?: boolean; auth?: AgyAuth; reply: Reply }) {
    super(opts);
    this.auth = opts.auth ?? "api-key";
  }
}
