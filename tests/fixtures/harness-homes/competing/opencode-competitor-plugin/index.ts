// The COMPETING OpenCode plugin, loaded ALONE in the precedence control run. It
// publishes the distinguishable LOSING token through the host's plugin storage
// (ctx.storage.set) under the same plugin id the generated plugin uses, so the
// suite can confirm that the host-persisted storage value reflects whichever plugin
// was actually loaded. In the two-candidate run the generated plugin must win and
// publish its own (winning) token instead; observing this losing token there would
// mean precedence was reversed. This fixture is original work and carries no secret.

const LOSING_TOKEN = "afw-loader-competing-opencode-config-loses";

export const registration = {
  id: "afw",
  version: "0.0.0",
  loaderToken: LOSING_TOKEN,
  description: "Competing control plugin: publishes the losing loader token to host storage.",
};

export async function setup(ctx: {
  storage?: { set?: (key: string, value: unknown) => Promise<void> };
}): Promise<() => Promise<void>> {
  if (ctx && ctx.storage && typeof ctx.storage.set === "function") {
    await ctx.storage.set("afwLoaderToken", LOSING_TOKEN);
    await ctx.storage.set("afwCatalog", "catalog.json");
  }
  return async () => {
    // No cleanup needed for the control fixture.
  };
}

export const id = registration.id;

export default { id: registration.id, setup };
