// A DELIBERATELY REGRESSED second client — used ONLY by the detached self-test to prove a
// MISSING observation fails the leg with its own reason and is never reported as a bearer
// finding. It is the shipped second client, except that its final `streams` observation
// (the bearer scan of the processes it launched) never reaches stdout. Every other
// observation, the private receipt and the exit are the shipped ones. Never wired into a
// leg or a gate.

import { main } from "../second-client.ts";

const write = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
  // THE REGRESSION: the final stream observation is dropped (its write still "completes").
  if (String(chunk).includes('"kind":"streams"')) {
    const done = rest.find((arg): arg is () => void => typeof arg === "function");
    if (done) queueMicrotask(done);
    return true;
  }
  return write(chunk, ...rest);
}) as typeof process.stdout.write;

main();
