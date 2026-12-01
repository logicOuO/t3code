// @effect-diagnostics nodeBuiltinImport:off - Privacy guards inspect desktop sources without launching Electron.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DesktopClerk from "./app/DesktopClerk.ts";
import * as DesktopManagedPolicy from "./app/DesktopManagedPolicy.ts";
import * as DesktopUpdatePolicy from "./updates/DesktopUpdatePolicy.ts";

function productionSources(directory: string): Array<{ path: string; source: string }> {
  return NodeFS.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) return productionSources(path);
    return entry.name.endsWith(".ts") && !/\.(?:test|testkit)\.ts$/.test(entry.name)
      ? [{ path, source: NodeFS.readFileSync(path, "utf8") }]
      : [];
  });
}

const sources = productionSources(import.meta.dirname);

it("keeps Clerk bridges and official ingestion out of desktop production sources", () => {
  for (const { path, source } of sources) {
    for (const forbidden of [
      "createClerkBridge",
      "exposeClerkBridge",
      "@clerk/electron",
      "ingest.t3.codes",
      "challenges.cloudflare.com",
    ]) {
      assert.notInclude(source, forbidden, path);
    }
  }
  assert.isUndefined(DesktopClerk.desktopClerkFrontendApiHostname);
});

it.effect("disables automatic updates by default and preserves explicit administrator policy", () =>
  Effect.gen(function* () {
    const defaults = yield* DesktopUpdatePolicy.DesktopUpdatePolicy.pipe(
      Effect.provide(
        DesktopUpdatePolicy.layer.pipe(Layer.provide(DesktopManagedPolicy.layerTest())),
      ),
    );
    assert.equal(defaults.mode, "off");
    assert.isFalse(defaults.allowNightly);
    const managed = yield* DesktopUpdatePolicy.DesktopUpdatePolicy.pipe(
      Effect.provide(
        DesktopUpdatePolicy.layer.pipe(
          Layer.provide(
            DesktopManagedPolicy.layerTest({
              schemaVersion: 1,
              organization: "Example Corp",
              limits: { updates: { mode: "auto" } },
            }),
          ),
        ),
      ),
    );
    assert.equal(managed.mode, "auto");
  }),
);
