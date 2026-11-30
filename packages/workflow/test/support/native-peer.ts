// Original offline peer for the three native protocols. Its only state is the test's scratch directory.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const [route, scenario, ...args] = process.argv.slice(2);
const inputs = join(process.cwd(), "requests.jsonl");
const state = join(process.cwd(), "thread.json");
const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const log = (value: unknown) => appendFileSync(inputs, JSON.stringify(value) + "\n");
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const option = (name: string) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const text = "ready";
const number = { lines: 3 };
const complete = scenario !== "failed";
const turn = "accepted-turn-7";
const thread = "thread-23";
log({ route, args });

if (args[0] === "app-server") {
  let initialized = false;
  let configured = false;
  for await (const line of lines) {
    const { method, id, params } = JSON.parse(line);
    log({ method, params });
    const result = (value: unknown) => emit({ id, result: value });
    if (args.length !== 1) process.exit(2);
    switch (method) {
      case "initialize": result({ userAgent: "offline" }); break;
      case "initialized": initialized = true; break;
      case "thread/read": {
        const saved = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : [];
        result({thread:{ id:params.threadId, turns: params.includeTurns && params.threadId === thread ? saved : [] }});
        break;
      }
      case "thread/resume":
      case "thread/start":
        if (!initialized || method === "thread/resume" && params.threadId !== thread) process.exit(2);
        configured = true;
        emit({method:"thread/started", params:{thread:{id:thread}}});
        if (scenario === "disconnect-thread") process.exit(1);
        result({ thread: { id:thread }, model:params.model,
          ...(scenario === "no-effort" ? {} : { reasoningEffort:params.config.model_reasoning_effort }) });
        break;
      case "turn/start": {
        if (!configured || params.threadId !== thread || !Array.isArray(params.input) || params.input.length !== 1) process.exit(2);
        writeFileSync(state, JSON.stringify([{id:turn,status:"inProgress"}]));
        emit({ method:"turn/started", params:{ threadId:thread, turn:{ id:turn,status:"inProgress" } } });
        result({turn:{id:turn,status:"inProgress"}});
        if (scenario === "hold") break;
        const notify = (method:string, value:unknown) => emit({method,params:value});
        if (scenario === "rerouted") notify("model/rerouted", {threadId:thread,turnId:turn,fromModel:params.model,toModel:"different",reason:"alternate"});
        notify("item/completed", {threadId:thread,turnId:turn,item:{id:"msg",type:"agentMessage",text:"outputSchema" in params ? JSON.stringify(number) : text}});
        const status = complete ? "completed" : "failed";
        writeFileSync(state,JSON.stringify([{ id:turn,status }]));
        notify("turn/completed",{threadId:thread,turn:{id:turn,status}});
        break;
      }
      default: emit({id,error:{code:-32601,message:"Unknown method"}});
    }
  }
} else {
  const input: string[] = [];
  for await (const line of lines) input.push(line);
  const prompt = route === "agy" ? JSON.parse(input.join("\n")).message.content : input.join("\n");
  if (route === "agy" && (option("--input-format") !== "stream-json" || option("--output-format") !== "stream-json")) process.exit(2);
  if (route === "claude" && (!args.includes("-p") || option("--output-format") !== "stream-json" || !args.includes("--verbose"))) process.exit(2);
  if (route === "codex" && (!args.includes("exec") || !args.includes("--json") || !args.includes("-"))) process.exit(2);
  const file = option("--output-schema");
  const rawSchema = file ? readFileSync(file,"utf8") : option("--json-schema");
  log({prompt, ...(rawSchema === undefined ? {} : { schema:JSON.parse(rawSchema) })});
  if (scenario === "invalid-utf8") { process.stdout.write(Uint8Array.of(255)); process.exit(0); }
  if (scenario === "truncated") { process.stdout.write('{"bad"'); process.exit(0); }
  if (scenario === "null") { emit(null); process.exit(0); }
  if (route === "codex") {
    emit({type:"thread.started",thread_id:thread});
    emit({type:"turn.started"});
    if (scenario === "write") {
      writeFileSync(join(process.cwd(),"notes.md"), "worker change\n");
      emit({type:"item.completed",item:{id:"edit",type:"file_change",status:"completed",changes:[{kind:"update",path:"notes.md"}]}});
    }
    emit({type:"item.completed",item:{id:"message",type:"agent_message",text:rawSchema === undefined ? text : JSON.stringify(number)}});
    emit({type:complete ? "turn.completed":"turn.failed"});
  } else if (route === "claude") {
    emit({type:"system",subtype:"init",session_id:"session-13"});
    if (scenario === "write" || scenario === "denied-write") {
      const target = join(process.cwd(),"notes.md");
      emit({type:"assistant",session_id:"session-13",message:{content:[{type:"tool_use",name:"Write",id:"edit",input:{file_path:target}}]}});
      if (scenario === "write") writeFileSync(target, "worker change\n");
      emit({type:"user",session_id:"session-13",message:{content:[{type:"tool_result",tool_use_id:"edit",is_error:scenario === "denied-write"}]}});
    }
    if (scenario === "model-conflict") emit({type:"assistant",session_id:"session-13",message:{model:"different",content:[]}});
    if (scenario === "hold") await new Promise<void>(() => {setInterval(() => {},1000);});
    emit({type:"result",session_id:"session-13",subtype:complete ? "success" : "error",
      result:text, ...(rawSchema === undefined || scenario === "absent" ? {} : {structured_output:number})});
  } else if (route === "agy") {
    emit({event:"init",conversation_id:"conversation-12",init:{model:scenario === "model-conflict" ? "different" : option("--model")}});
    if (scenario === "write" || scenario === "denied-write") {
      const target = join(process.cwd(),"notes.md");
      if (scenario === "write") writeFileSync(target, "worker change\n");
      emit({event:"step_update",step_update:{conversation_id:"conversation-12",state:"DONE",step_type:"tool",tool_name:"write_to_file",
        tool_info:{name:"write_to_file",parameters:{TargetFile:target},...(scenario === "denied-write" ? {error:{type:"denied"}} : {})}}});
    }
    emit({event:"result",result:{conversation_id:"conversation-12",status:complete ? "SUCCESS" : "ERROR",response:text,
      ...(rawSchema === undefined || scenario === "absent" ? {} : { structured_output:number })}});
  } else process.exit(2);
}
