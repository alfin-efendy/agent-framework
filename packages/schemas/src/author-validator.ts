import Ajv2020 from "ajv/dist/2020";
import type { ValidateFunction } from "ajv";
import addFormats from "ajv-formats";

/** Each authored document owns its resource namespace, including all local references. */
export function compileAuthorValidator(schema: unknown): ValidateFunction {
  const ajv = new Ajv2020({
    strict: true, strictRequired: false, allErrors: true, allowUnionTypes: true,
  });
  addFormats(ajv);
  const validator = ajv.compile(schema as object | boolean);
  if ("$async" in validator) throw new Error("asynchronous author schemas are unsupported");
  return validator;
}
