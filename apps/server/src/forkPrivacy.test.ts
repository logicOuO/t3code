// @effect-diagnostics nodeBuiltinImport:off - Privacy guards inspect production sources without starting a server.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerConfig from "./config.ts";
import * as CloudLink from "./cloud/CloudLink.ts";
import {
  cloudCliOAuthConfig,
  hasCloudPublicConfig,
  relayUrlConfig,
  resolveRelayClientTracingConfig,
} from "./cloud/publicConfig.ts";
import { allowedFor } from "./cloud/relayTracing.ts";
import { FeedbackOffError } from "./feedback/FeedbackReport.ts";
import * as FeedbackService from "./feedback/FeedbackService.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";

function productionSources(directory: string): Array<{ path: string; source: string }> {
  return NodeFS.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "testUtils" ? [] : productionSources(path);
    return entry.name.endsWith(".ts") && !/\.(?:test|testkit)\.ts$/.test(entry.name)
      ? [{ path, source: NodeFS.readFileSync(path, "utf8") }]
      : [];
  });
}

const sources = productionSources(import.meta.dirname);

it("keeps official ingest credentials and active service layers out of production wiring", () => {
  const activeLayers = [
    ["telemetry/AnalyticsService.ts", /\bAnalyticsService\.layer\b/],
    ["relay/AgentAwarenessRelay.ts", /\bAgentAwarenessRelay\.layer\b/],
    ["cloud/CloudLink.ts", /\bCloudLink\.layer\b/],
    ["cloud/ConnectReachability.ts", /\bConnectReachability\.layer\b/],
    ["cloud/ManagedEndpointRuntime.ts", /\bCloudManagedEndpointRuntime\.layer\b/],
    ["cli/connect.ts", /\bRelayClient\.layerCloudflared\b/],
    ["feedback/FeedbackService.ts", /\bFeedback(Service)?\.layer\b/],
  ] as const;
  for (const { path, source } of sources) {
    assert.notInclude(source, "ingest.t3.codes", path);
    assert.notMatch(source, /phc_[A-Za-z0-9]{8,}/, path);
    for (const [definition, pattern] of activeLayers) {
      if (path !== NodePath.join(import.meta.dirname, definition))
        assert.notMatch(source, pattern, path);
    }
  }
});

it.effect("does not deliver analytics without an explicit key and host", () => {
  const requests: string[] = [];
  const client = HttpClient.make((request) => {
    requests.push(request.url);
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })));
  });
  return Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    yield* analytics.record("test.privacy");
    yield* analytics.flush;
    assert.deepEqual(requests, []);
  }).pipe(
    Effect.provide(
      AnalyticsService.layer.pipe(
        Layer.provide(
          ServerConfig.ServerConfig.layerTest(import.meta.dirname, { prefix: "t3-fork-privacy-" }),
        ),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: true })),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.scoped,
  );
});

it.effect("builds disabled analytics and relay services without secret storage", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    assert.isFalse(yield* analytics.record("test.privacy"));
    yield* analytics.flush;
    yield* analytics.recordOwners([], "server");
    const link = yield* CloudLink.CloudLink;
    assert.deepEqual(yield* link.linkState(), {
      linked: false,
      linkRevoked: false,
      cloudUserId: null,
      relayUrl: null,
      relayIssuer: null,
      managedTunnelActive: false,
      publishAgentActivity: false,
      holdWebhooksWhileOffline: false,
    });
    assert.deepEqual(yield* link.unlink(), {
      ok: true,
      endpointRuntimeStatus: { status: "disabled" },
    });
    const refused: ReadonlyArray<Effect.Effect<unknown, Error>> = [
      link.linkProof({
        challenge: "challenge",
        relayIssuer: "https://relay.example.test",
        endpoint: {
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
          providerKind: "manual",
        },
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      }),
      link.applyRelayConfig({
        relayUrl: "https://relay.example.test",
        cloudUserId: "user-1",
        environmentCredential: "credential",
        cloudMintPublicKey: "key",
        endpointRuntime: null,
      }),
      link.updatePreferences({ publishAgentActivity: true }),
      link.updateLiveActivityPreference(true),
      link.answerHealthRequest({ proof: "proof" }),
      link.mintCredential({ proof: "proof" }),
    ];
    for (const operation of refused) {
      const error = yield* Effect.flip(Effect.asVoid(operation));
      assert.instanceOf(error, ManagedLimits.ManagedPolicyRefusedError);
      assert.include(error.message, "This build");
    }
    assert.isNull(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773"));
    assert.deepEqual(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773"), {
      status: "not_linked",
    });
    assert.isFalse(yield* link.recoverManagedTunnel("http://127.0.0.1:3773"));
    assert.isFalse(yield* link.startManagedTunnelIfOriginConfirmed("http://127.0.0.1:3773"));
    assert.isFalse(yield* link.releaseManagedTunnelOnShutdown());
    const relay = yield* AgentAwarenessRelay.AgentAwarenessRelay;
    yield* relay.start();
    yield* relay.publishThread(ThreadId.make("thread-privacy"));
    yield* relay.requestCatchUp();
    yield* relay.drain;
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        AnalyticsService.layerDisabled,
        CloudLink.layerDisabled,
        AgentAwarenessRelay.layerDisabled,
      ),
    ),
    Effect.scoped,
  ),
);

it.effect("refuses cloud configuration even with explicit environment overrides", () =>
  Effect.gen(function* () {
    assert.isTrue((yield* Effect.exit(relayUrlConfig))._tag === "Failure");
    assert.isTrue((yield* Effect.exit(cloudCliOAuthConfig))._tag === "Failure");
    assert.isFalse(hasCloudPublicConfig);
    assert.isNull(
      resolveRelayClientTracingConfig({
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://x.test/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "d",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "t",
        T3CODE_TELEMETRY_ENABLED: "true",
      }),
    );
    assert.isFalse(allowedFor({ T3CODE_TELEMETRY_ENABLED: "true" }, undefined));
  }).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_RELAY_URL: "https://relay.example.test",
          T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
        }),
      ),
    ),
  ),
);

it.effect("refuses requested and unprompted feedback without other services", () =>
  Effect.gen(function* () {
    const feedback = yield* FeedbackService.FeedbackService;
    for (const userRequested of [true, false]) {
      const error = yield* feedback
        .submit(
          {
            kind: "bug",
            subject: "general",
            expected: "local",
            actual: "local",
            workaround: "",
            userRequested,
            turns: 1,
          },
          { source: "mcp" },
        )
        .pipe(Effect.flip);
      assert.instanceOf(error, FeedbackOffError);
    }
  }).pipe(Effect.provide(FeedbackService.layerDisabled)),
);

it("preserves remote LAN and Tailscale clients", () => {
  assert.isTrue(ManagedLimits.allowsRemoteClients({ document: undefined }));
});
