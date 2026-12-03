// A DELIBERATELY REGRESSED library client — used ONLY by the detached self-test to prove
// a MISSING refusal observation fails the leg with its own reason and is never recorded
// as an accepted test driver. It is the shipped library client, except that its
// `refusal` observation never reaches stdout; the refusal itself, every other role and
// the exit are the shipped ones. Never wired into a leg or a gate.

import { main } from "../library-client.ts";

const write = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
  // THE REGRESSION: the refusal observation is dropped (its write still "completes").
  if (String(chunk).includes('"kind":"refusal"')) {
    const done = rest.find((arg): arg is () => void => typeof arg === "function");
    if (done) queueMicrotask(done);
    return true;
  }
  return write(chunk, ...rest);
}) as typeof process.stdout.write;

main();
