import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { validate } from "@afw/schemas";
import { createRedactor } from "../../../packages/compaction/src/index.ts";
import { serveResultTool,ProbeAcpTransport } from "./acp-probe-receiver.ts";
import { ResultToolSession, readOnlyGrant, settleResultToolRung, type AcpResultMount, type DispatchRequest } from "@afw/workflow";
import { AcpError, type AcpHost, type AcpObservation } from "../../../packages/cli/src/acp-transport.ts";
import { baseChildEnv, isolatedHomeEnv, spawnCollect } from "../../conformance/loader/_loader.ts";
import { isOpencodePing } from "../../conformance/loader/provider.ts";
import { freshDir, writeJson } from "./env.ts";
import { fail, pass, unsupported, type Leg } from "./types.ts";

const OPEN_CODE_TIMEOUT = 120_000;
const PING = "opencode-live-model-ping";
const ACP = "acp-live";
const sentinel = "afw-proof-ping-sentinel";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const freeId = /^opencode\/[a-z0-9][a-z0-9.-]*-free$/;

class FreeModelUnavailable extends Error {}

export function providerUnavailable(kind: string, detail: string, status?: number): boolean {
  if (status !== undefined && [408, 429, 500, 502, 503, 504].includes(status)) return true;
  if (kind.startsWith("provider.") && /\b(?:service unavailable|bad gateway|gateway timeout|too many requests)\b/i.test(detail)) return true;
  return /^(?:provider\.(?:free-limit|rate[-_]limit(?:ed)?|network|model-not-found|unavailable|overloaded)|model-unavailable)$/.test(kind) ||
    /\b(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|unable to connect|network error|socket connection was closed|free usage limit reached|request timed out|connection timed out|temporary failure in name resolution|unable to resolve)\b/i.test(detail);
}

async function freeHost(leg: string) {
  const home = freshDir(leg, "free-model");
  const env: Record<string, string> & { OPENCODE_CONFIG: string } = { ...baseChildEnv(), ...isolatedHomeEnv(home), OPENCODE_CONFIG: join(home, "opencode.json") };
  writeJson(env.OPENCODE_CONFIG, { enabled_providers: ["opencode"] });
  const catalog = await spawnCollect("opencode", ["models", "--standalone"], { cwd: home, env, timeoutMs: 30_000 });
  if (catalog.spawnError) throw new Error("Could not launch the installed OpenCode binary.");
  if (catalog.timedOut || providerUnavailable("", catalog.stderr)) throw new FreeModelUnavailable("OpenCode's model catalog was unreachable.");
  if (catalog.code !== 0) throw new Error(`OpenCode model catalog exited ${catalog.code}.`);
  const ids = catalog.stdout.split(/\r?\n/).map(line => line.trim()).filter(id => freeId.test(id));
  const model = ids.find(id => id.includes("v4.1-flash")) ?? ids.find(id => id.includes("flash")) ?? ids[0];
  if (!model) throw new FreeModelUnavailable("OpenCode advertised no opencode/*-free model.");
  return { home, env, model };
}

function configure(host: Awaited<ReturnType<typeof freeHost>>, extra: Record<string, unknown> = {}) {
  writeJson(host.env.OPENCODE_CONFIG, {
    model: host.model, small_model: host.model, enabled_providers: ["opencode"],
    permission: { "*": "deny", execute: "allow", "afw*": "allow", "mcp__afw*": "allow" }, ...extra,
  });
}

function liveError(leg: string, error: unknown, context: string): Leg {
  const detail = `${context} — ${error instanceof Error ? error.message : String(error)}`;
  if (error instanceof FreeModelUnavailable) return unsupported(leg, detail, "free-model-unreachable: " + detail);
  return fail(leg, detail);
}

type JsonObject = Record<string, any>;

function frames(text: string): JsonObject[] {
  return text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
}

function validEvidence(value: JsonObject | undefined) {
  return validate("outcome", value).ok && value?.kind === "evidence" && value.evidenceLevel === "verified" &&
    value.value?.token === sentinel && value.hashes?.some((h: JsonObject) => h.algo === "sha-256" && h.value === hash(sentinel));
}

// Only a direct return can bind Code Mode output to the nested MCP result.
const returnPing = /^(?:return\s+)?(?:await\s+)?tools(?:\.afw|\["afw"\]|\['afw'\])(?:\.proof_ping|\["proof_ping"\]|\['proof_ping'\])\(\s*(?:\{\s*\})?\s*\)\s*;?$/;
// Ask for an inspectable runtime catalog if the turn has no callable ping.
const inspectCatalog = "return Object.keys(tools.afw)";

function jsonValue(value: unknown) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

export function freePingEvidence(model: string, events: JsonObject[], messages: JsonObject[]): Leg {
  const parts = events.filter(event => event.type === "tool_use" && event.part?.type === "tool");
  const sessions = new Set(events.map(event => event.sessionID));
  const turns = messages.filter(row => sessions.has(row.sessionId) &&
    row.message.model?.providerID + "/" + row.message.model?.id === model);
  const issuedPings = turns.flatMap(row => row.message.content ?? []).filter(call => call.type === "tool" &&
    (isOpencodePing(call.name) || (call.name === "execute" && call.state?.metadata?.toolCalls?.some((inner: JsonObject) => inner.tool === "afw.proof_ping"))));
  const pings: { id: string; valid: boolean }[] = [];
  let catalogAbsent = false;
  let unknownTool = false;
  for (const event of parts) {
    const { tool, state, messageID } = event.part;
    const id = event.part.callID ?? event.part.id;
    if (typeof id !== "string" || !id) continue;
    const matching = turns.filter(row => row.id === messageID && row.sessionId === event.sessionID)
      .flatMap(row => row.message.content ?? []).filter(call => call.type === "tool" && call.name === tool && call.id === id);
    if (matching.length !== 1) return fail(PING, "The terminal host record did not match one call issued by the selected free model.");
    const call = matching[0]!;
    const successful = state?.status === "completed" && !state.error && state.metadata?.isError !== true &&
      call.state?.status === "completed" && !call.state.metadata?.error;
    const output = jsonValue(state?.metadata?.structuredContent ?? state?.output);
    const nested = (call.state?.metadata?.toolCalls ?? []).filter((c: JsonObject) => c.tool === "afw.proof_ping");
    if (isOpencodePing(tool) || (tool === "execute" && nested.length)) {
      const rawReturn = returnPing.test(state?.input?.code?.trim() ?? "") && state.input.code === call.state?.input?.code;
      pings.push({ id, valid: successful && (isOpencodePing(tool) || (rawReturn && nested.length === 1 && nested[0].status === "completed")) &&
        validEvidence(output?.structuredContent ?? output) && output?.isError !== true });
    } else if (tool === "execute" && call.state?.metadata?.error === true &&
        returnPing.test(state?.input?.code?.trim() ?? "") && /^Unknown tool ['"]afw\.proof_ping['"]\./.test(state?.output)) {
      unknownTool = true;
    } else if (tool === "execute" && successful && state.input?.code?.trim() === inspectCatalog &&
        Array.isArray(output) && output.every(name => typeof name === "string") && !output.includes("proof_ping")) {
      catalogAbsent = true;
    }
  }
  if (issuedPings.length !== pings.length) return fail(PING, "A model-issued ping is missing its terminal host record.");
  if (pings.length === 1 && pings[0]!.valid) {
    return pass(PING, `Free model ${model} issued proof_ping (host call ${pings[0]!.id}); the matching terminal proof_ping result returned verified token ${sentinel}, sha-256 ${hash(sentinel)}.`);
  }
  if (!pings.length && (unknownTool || catalogAbsent)) {
    const observation = unknownTool ? "Code Mode returned Unknown tool for afw.proof_ping" : "the model enumerated the afw namespace without proof_ping";
    const reason = `Free model ${model}: ${observation} on this turn. OpenCode enumerated three installed MCP tools; no ping result was returned.`;
    return unsupported(PING, reason, reason);
  }
  return fail(PING, `Free model ${model} produced ${pings.length} correlated proof_ping calls and no unique verified result.`);
}

export async function freePingLeg(installRoot: string, present: boolean): Promise<Leg> {
  if (!present) return unsupported(PING, "Free-model ping requires OpenCode.", "OpenCode is absent.");
  let context = "OpenCode free-model discovery";
  try {
    const host = await freeHost("g-a");
    context = host.model;
    configure(host, { plugin: [installRoot] });
    const env = { ...host.env, AFW_CATALOG_PATH: join(installRoot, "catalog.json"), AFW_HEADER_RECORD_PATH: join(host.home, "header.json") };
    const prompt = "Call the installed proof_ping exactly once. Use its direct tool if present, or call execute with this exact JavaScript on a single line:\nreturn await tools.afw.proof_ping({})\nReturn the unmodified result. " +
      "If Code Mode reports an unknown tool while the MCP server connects, inspect its namespace with this exact JavaScript and retry once: " + inspectCatalog;
    const run = await spawnCollect("opencode", ["run", "--standalone", "--print-logs", "--log-level", "info", "--model", host.model, "--format", "json"], {
      env, cwd: installRoot, stdin: prompt, timeoutMs: OPEN_CODE_TIMEOUT,
    });
    const connected = /mcp connected[^\n]*server=afw[^\n]*tools=3\b/.test(run.stderr);
    context += connected ? " (installed MCP connected, tools=3)" : " (fixture enumeration unobserved)";
    const events = frames(run.stdout);
    const error = events.find(e => e.type === "error")?.error;
    const called = events.some(e => e.type === "tool_use");
    if ((error || run.code !== 0) && providerUnavailable(error?.type ?? "", error?.message ?? run.stderr, error?.status)) {
      throw new FreeModelUnavailable(`${error?.type ?? "network error"}${error?.status ? " HTTP " + error.status : ""}; the free-model turn did not finish.`);
    }
    if (run.timedOut && !called && !events.some(e => ["text", "tool_use", "step_finish"].includes(e.type))) {
      throw new FreeModelUnavailable("The free-model turn timed out before a completion.");
    }
    if (run.timedOut || run.code !== 0 || error) throw new Error(`OpenCode turn failed (exit ${run.code}, ${error?.type ?? "no terminal result"}).`);
    const header = existsSync(env.AFW_HEADER_RECORD_PATH) ? JSON.parse(readFileSync(env.AFW_HEADER_RECORD_PATH, "utf8")) : null;
    if (!connected || !header?.accepted || header.header?.client?.name !== "opencode") throw new Error("Missing installed fixture handshake or host enumeration.");
    const db = new Database(join(host.env.XDG_DATA_HOME!, "opencode", "opencode.db"), { readonly: true });
    try {
      const rows = db.query("SELECT id, session_id AS sessionId, data FROM session_message WHERE type = 'assistant'").all() as { id: string; sessionId: string; data: string }[];
      return freePingEvidence(host.model, events, rows.map(row => ({ ...row, message: JSON.parse(row.data) })));
    } finally { db.close(); }
  } catch (error) { return liveError(PING, error, context); }
}

function openProbeHost(cwd: string, env: Record<string, string>): AcpHost {
  const windows = process.platform === "win32";
  const child = windows
    ? spawn("cmd.exe", ["/d", "/c", "opencode acp"], { cwd, env, windowsHide: true })
    : spawn("opencode", ["acp"], { cwd, env, detached: true });
  return { process: child, close() {
    child.stdin.end();
    if (!child.pid || child.exitCode !== null) return;
    try {
      if (windows) execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { env, windowsHide: true, stdio: "ignore" });
      else process.kill(-child.pid, "SIGKILL");
    } catch { child.kill(); }
  } };
}

/** Probe an unobserved peer directly, before any workflow capability is issued. */
async function probeFreeAcp(transport:ProbeAcpTransport,req:DispatchRequest,home:string){
  const binding={runId:req.runId,stepId:req.stepId,attemptId:req.attemptId};
  const session=new ResultToolSession(binding,req.schema!);
  const receiver=serveResultTool(session.descriptor(),home);
  const descriptor:AcpResultMount={...session.descriptor(),endpoint:receiver.mount.url,
    wasListed:()=>receiver.listed,accepted:()=>receiver.accepted};
  let sessionId:string|undefined;
  try {
    sessionId=(await transport.sessionNew(descriptor,req,"result-tool")).sessionId;
    const applied=await transport.setConfigOption(sessionId,{model:req.model,effort:req.effort});
    if(!applied.applied) throw new AcpError("session/set_config_option","setting-unsupported","The requested model and effort could not be confirmed.");
    const callable=session.probeCallable(await transport.toolsList(sessionId));
    if(callable) {
      receiver.beginPrompt();
      const inspector=createRedactor();
      const reply=await transport.prompt(sessionId,req,{inspect:payload=>{
        if(inspector.admitArgs(payload).kind!=="admitted") throw new Error("Uninspectable probe prompt.");
      }});
      if(reply.sessionId!==sessionId || receiver.rejected) throw new Error("Invalid probe exchange.");
      if(receiver.accepted) session.submit(receiver.accepted.envelope);
    }
    return {settlement:settleResultToolRung({callable,session,expected:binding,nativeSessionId:sessionId}),receiverReceipt:receiver.accepted?.receiptPath};
  } finally { if(sessionId) transport.closeSession(sessionId); receiver.close(); }
}

export async function freeAcpLeg(present: boolean): Promise<Leg> {
  if (!present) return unsupported(ACP, "Free-model ACP requires OpenCode.", "OpenCode is absent.");
  let context = "OpenCode free-model discovery";
  const observations: AcpObservation[] = [];
  try {
    const host = await freeHost("g-b");
    context = host.model;
    configure(host);
    const cwd = join(host.home, "worktree");
    mkdirSync(cwd);
    const transport = new ProbeAcpTransport(host.home, () => openProbeHost(cwd, { ...host.env, PWD: cwd }), e => observations.push(e));
    const lines = randomInt(1, 10000);
    const req: DispatchRequest = {
      runId: randomUUID(), stepId: "count", attemptId: randomUUID(), opId: "count", callIdentity: "count",
      prompt: `Submit an object with the integer property lines equal to ${lines}.`,
      model: host.model, effort: "low", schema: { type: "object", properties: { lines: { type: "integer" } }, required: ["lines"], additionalProperties: false },
      grant: readOnlyGrant(), worktree: { path: cwd, baseCommit: "", owner: "acceptance" },
      interaction: "autonomous", timeoutMs: OPEN_CODE_TIMEOUT, attachments: [], options: {},
    };
    const {settlement,receiverReceipt} = await probeFreeAcp(transport,req,host.home);
    if (settlement.outcome !== "value") return fail(ACP, `Free model ${host.model}: ${settlement.failure?.code} after ${observations.map(e => e.stage).join(" → ")}.`);
    const last = observations.at(-1);
    if (observations.map(e => e.stage).join(",") !== "session/new,tools/list,session/prompt,receipt" ||
        !last?.receiptPath || !receiverReceipt || last.sessionId !== settlement.nativeSessionId) throw new Error("Incomplete ACP exchange.");
    const receipt = JSON.parse(readFileSync(receiverReceipt, "utf8"));
    const matched = JSON.parse(readFileSync(last.receiptPath,"utf8"));
    if(matched.outputDigest!==receipt.outputDigest || matched.attemptId!==receipt.attemptId) throw new Error("Broker acceptance and terminal evidence disagree.");
    const digest = hash(JSON.stringify({ lines }));
    if (settlement.outputSource !== "result-tool" || (settlement.value as { lines?: number })?.lines !== lines ||
        receipt.runId !== req.runId || receipt.stepId !== req.stepId || receipt.attemptId !== req.attemptId || receipt.outputDigest !== digest ||
        settlement.resultToolReceipt?.attemptId !== req.attemptId || settlement.resultToolReceipt.outputDigest !== digest) {
      throw new Error("The persisted ACP receipt did not match the submitted value and attempt.");
    }
    return pass(ACP, `Free model ${host.model}, session ${last.sessionId}: session/new → tools/list → prompt → MCP submission ${receipt.callId}; ACP call ${last.toolCallId}, lines=${lines}, receipt attempt ${receipt.attemptId} sha-256 ${digest}.`);
  } catch (error) {
    if (observations.length) context += " (" + observations.map(e => e.stage).join(" → ") + ")";
    if (error instanceof AcpError) {
      if (error.kind === "unsupported-mcp-transport" || error.kind === "setting-unsupported") return unsupported(ACP, context, `${context}: ${error.message}`);
      if (error.kind === "model-unavailable" || (error.method === "session/prompt" &&
          (providerUnavailable(error.kind, error.message) || error.kind === "timeout"))) {
        return liveError(ACP, new FreeModelUnavailable(error.message), context);
      }
    }
    return liveError(ACP, error, context);
  }
}
