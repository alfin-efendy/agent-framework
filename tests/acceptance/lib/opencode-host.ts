// OpenCode (ACP) honest limitation for the G-B ACP live rung (spec sections 9.1,
// 9.7, 16; plan task T11).
//
// OpenCode is NOT blanket-unsupported (review acceptance #4): its loader facts
// (precedence, header, reachability, hook) ARE proven offline through the LOCAL
// provider in G-A (reusing the loader-conformance drive — OpenCode needs no cloud
// login, so an `opencode auth list` check is the WRONG gate and is not used here). The
// deterministic ACP WIRE contract (session/new injection, the non-consuming tools/list
// probe, the outer-envelope submission, the persisted receipt and the failure modes)
// is proven offline by G-B's cross-driver and fixtures legs.
//
// The ONE thing that genuinely cannot run offline is the MODEL-ISSUED ACP result-tool
// SUBMISSION: it needs a real OpenCode model turn that CALLS the injected result tool,
// and OpenCode routes external/injected MCP tools through Code Mode only AFTER a
// headless run's tool catalog is built — so a model-issued submission is not obtainable
// in that run mode. G-B records that specific limitation honestly as `unsupported`.

/** The exact, value-free reason the MODEL-ISSUED ACP result-tool submission is unsupported offline. */
export const OPENCODE_ACP_MODEL_TURN_LIMITATION =
  "the model-issued ACP result-tool submission requires a real OpenCode model turn that issues the injected " +
  "result tool; it is genuinely not obtainable offline in OpenCode's headless run mode (external/injected MCP " +
  "tools are routed through Code Mode after the headless run's tool catalog is built). The deterministic ACP wire " +
  "contract — session/new inject → tools/list probe → submission → receipt, and the absent/stale/duplicate/invalid " +
  "failure modes — is proven offline by the cross-driver and fixtures legs";
