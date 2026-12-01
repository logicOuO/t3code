// @effect-diagnostics nodeBuiltinImport:off - Privacy guards inspect web sources without a browser.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  hasCloudPublicConfig,
  relayTelemetryEnabled,
  resolveCloudPublicConfig,
  resolveRelayTracingConfig,
} from "./publicConfig";

function productionSources(directory: string): Array<{ path: string; source: string }> {
  return NodeFS.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) return productionSources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(?:test|testkit)\.tsx?$/.test(entry.name)
      ? [{ path, source: NodeFS.readFileSync(path, "utf8") }]
      : [];
  });
}

const sources = productionSources(NodePath.resolve(import.meta.dirname, ".."));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("keeps cloud and relay telemetry off despite cloud env, desktop consent and a hosted origin", () => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==");
  vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
  vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://x.test/v1/traces");
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "d");
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "t");
  vi.stubGlobal("window", {
    location: new URL("https://app.t3.codes"),
    desktopBridge: { getRelayTelemetryEnabled: () => true },
  });
  expect(hasCloudPublicConfig()).toBe(false);
  expect(resolveCloudPublicConfig()).toEqual({
    clerkPublishableKey: null,
    clerkJwtTemplate: null,
    relayUrl: null,
    relayTracing: { tracesUrl: null, tracesDataset: null, tracesToken: null },
  });
  expect(resolveRelayTracingConfig()).toBeNull();
  expect(relayTelemetryEnabled()).toBe(false);
});

it("keeps official ingest credentials out of web production sources", () => {
  for (const { path, source } of sources) {
    expect(source, path).not.toContain("ingest.t3.codes");
    expect(source, path).not.toMatch(/phc_[A-Za-z0-9]{8,}/);
  }
});
