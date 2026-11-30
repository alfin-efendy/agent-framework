// The typed error the script-facing admission path throws before dispatch.
//
// `agent()` admission is decided before any worker is launched (spec 4.1, 4.3,
// 6.3, 6.6). When a call cannot be admitted, the shared authority first records
// an ordered `admission-refused` observation (so the refused call leaves a
// durable trace and writes no dispatch), and the ledger then raises this error
// to the script. `reason` is that exact recorded refusal.

import type { AdmissionRefusal } from "../contracts/admission.ts";

export class BudgetRefusalError extends Error {
  readonly reason: AdmissionRefusal;
  constructor(reason: AdmissionRefusal) {
    super(reason);
    this.name = "BudgetRefusalError";
    this.reason = reason;
  }
}
