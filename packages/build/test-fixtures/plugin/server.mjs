#!/usr/bin/env node
// Minimal original stdio fixture server for @afw/build unit tests.
//
// This is original fixture source owned by T4; it is NOT the real fixture MCP
// server (servers/afw, @afw/server, owned by T6) and is never shipped. Its only
// job is to prove that the generated per-target MCP declaration's single-token
// launch command (`node server.mjs`) resolves and starts inside a temporary
// install root: it announces readiness on stdout, answers one line-delimited
// JSON request per line, and exits 0 when its input stream ends.
//
// It opens no network socket, reads no credential, and depends on nothing but
// the Node standard library, so it runs from a bare install root with plain node.

function reply(object) {
  process.stdout.write(JSON.stringify(object) + "\n");
}

function main() {
  reply({ server: "sample-fixture-server", status: "ready" });

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) {
        let request = null;
        try {
          request = JSON.parse(line);
        } catch {
          request = null;
        }
        const id = request && typeof request.id !== "undefined" ? request.id : null;
        reply({ id, ok: true });
      }
      newline = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => {
    process.exit(0);
  });
}

main();
