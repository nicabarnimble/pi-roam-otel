import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { resolvePublicConfig, withHeaders } from "../src/config.ts";

const env = {
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/base/",
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://traces.example/receive",
  OTEL_EXPORTER_OTLP_HEADERS: " Authorization=Bearer%20opaque%2Cvalue, x-token=a%3Db, bad=%zz, x-newline=%0a, content-type=wrong,host=wrong",
  OTEL_EXPORTER_OTLP_TIMEOUT: "1500",
  OTEL_RESOURCE_ATTRIBUTES: "service.name=resource-service, env=example%2Cvalue,broken=%zz,__proto__=rejected",
  OTEL_SERVICE_NAME: "environment-service",
};

test("4: reads all supported env vars and merges file settings without distributing headers", () => {
  const publicSettings = resolvePublicConfig({}, env);
  assert.equal(publicSettings.endpoint, "https://traces.example/receive");
  assert.equal(publicSettings.serviceName, "environment-service");
  assert.deepEqual({ ...publicSettings.resourceAttributes }, { env: "example,value" });
  assert.equal(publicSettings.timeoutMs, 1500);
  assert.equal(publicSettings.includePayloads, false);
  assert.equal(Object.hasOwn(publicSettings, "headers"), false);
  assert.doesNotMatch(JSON.stringify(publicSettings), /opaque|authorization|x-token/);
  assert.deepEqual({ ...withHeaders(publicSettings, env).headers }, { authorization: "Bearer opaque,value", "x-token": "a=b" });

  const merged = resolvePublicConfig({
    endpoint: "https://custom.example/path///", serviceName: "file-service", timeoutMs: 20_000, includePayloads: true,
    resourceAttributes: { env: "file", region: "example" },
  }, env);
  assert.equal(merged.endpoint, "https://custom.example/path/v1/traces");
  assert.equal(merged.serviceName, "file-service");
  assert.deepEqual({ ...merged.resourceAttributes }, { env: "file", region: "example" });
  assert.equal(merged.timeoutMs, 20_000);
  assert.equal(merged.includePayloads, true);
  assert.equal(resolvePublicConfig({ tracesEndpoint: "https://custom.example/exact" }, env).endpoint, "https://custom.example/exact");
  assert.equal(resolvePublicConfig({}, { OTEL_EXPORTER_OTLP_ENDPOINT: env.OTEL_EXPORTER_OTLP_ENDPOINT }).endpoint, "https://collector.example/base/v1/traces");
});

test("4: env headers are bound to the effective env collector origin", () => {
  const headers = (file: Parameters<typeof resolvePublicConfig>[0], source = env) =>
    ({ ...withHeaders(resolvePublicConfig(file, source), source).headers });
  assert.deepEqual(headers({ endpoint: "https://traces.example:443/another-path" }),
    { authorization: "Bearer opaque,value", "x-token": "a=b" });
  for (const tracesEndpoint of ["https://collector.example/receive", "https://traces.example:8443/receive", "http://traces.example/receive"]) {
    assert.deepEqual(headers({ tracesEndpoint }), {}, tracesEndpoint);
  }
  const baseOnly = { OTEL_EXPORTER_OTLP_ENDPOINT: env.OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: env.OTEL_EXPORTER_OTLP_HEADERS };
  assert.equal(withHeaders(resolvePublicConfig({ tracesEndpoint: "https://collector.example/receive" }, baseOnly), baseOnly)
    .headers.authorization, "Bearer opaque,value");
  const withoutEndpoint = { OTEL_EXPORTER_OTLP_HEADERS: env.OTEL_EXPORTER_OTLP_HEADERS };
  const fileOnly = resolvePublicConfig({ endpoint: "https://traces.example/" }, withoutEndpoint);
  assert.equal(fileOnly.endpoint, "https://traces.example/v1/traces");
  assert.deepEqual({ ...withHeaders(fileOnly, withoutEndpoint).headers }, {});
});

test("4: no default collector; invalid or explicitly disabled config fails closed", () => {
  assert.equal(resolvePublicConfig({}, {}).endpoint, null);
  assert.equal(resolvePublicConfig({ enabled: false }, env).endpoint, null);
  for (const endpoint of ["not a URL", "ftp://collector.example/", "https://user:secret@collector.example/", "https://collector.example/?key=secret", "https://collector.example/#fragment"])
    assert.equal(resolvePublicConfig({ endpoint }, env).endpoint, null);
  assert.equal(resolvePublicConfig({}, { OTEL_EXPORTER_OTLP_TIMEOUT: "NaN" }).timeoutMs, 10_000);
  assert.equal(resolvePublicConfig({}, { OTEL_EXPORTER_OTLP_TIMEOUT: "999999" }).timeoutMs, 30_000);
  assert.equal(resolvePublicConfig({}, { OTEL_RESOURCE_ATTRIBUTES: "service.name=resource-service" }).serviceName, "resource-service");
  assert.equal(resolvePublicConfig({}, {}).serviceName, "pi-roam");
});

test("4: MIT, no runtime dependencies, only public Roam imports, and no baked-in collector or credentials", () => {
  const root = new URL("../", import.meta.url);
  const read = (name: string) => readFileSync(new URL(name, root), "utf8");
  const pkg = JSON.parse(read("package.json"));
  const manifest = JSON.parse(read("plugin.json"));
  assert.equal(pkg.name, "pi-roam-otel");
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.engines.node, ">=26.15.1");
  assert.match(read("LICENSE"), /^MIT License\n[\s\S]+Permission is hereby granted/);
  assert.equal(pkg.version, manifest.version);
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.optionalDependencies ?? {}, {});
  assert.deepEqual(Object.keys(pkg.peerDependencies), ["@earendil-works/pi-roam"]);
  assert.equal(manifest.name, "nicabar.otel");
  assert.match(read("plugin.ts"), /plugin\("nicabar\.otel"\)/);

  const facets = ["contract.ts", "plugin.ts", "server.ts", "worker.ts"];
  const core = readdirSync(new URL("src/", root)).map((name) => `src/${name}`);
  const allowed = new Set(["@earendil-works/pi-roam/v1", "@earendil-works/pi-roam/v1/server",
    "@earendil-works/pi-roam/v1/worker", "@earendil-works/pi-roam/v1/worker/harness"]);
  for (const file of [...facets, ...core]) {
    const source = read(file);
    for (const [, specifier] of source.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
      const local = specifier?.startsWith(".") && new URL(specifier, new URL(file, root)).href.startsWith(root.href);
      assert.ok(specifier && (allowed.has(specifier) || local || specifier.startsWith("node:")), `${file}: ${specifier}`);
    }
    assert.doesNotMatch(source, /https?:\/\/[^\s"'`]+|Bearer\s+[\w-]+|\b\d{1,3}(?:\.\d{1,3}){3}\b/, file);
  }
  assert.match(read("worker.ts"), /\.atEnd\(stop\)/);
  assert.match(read("worker.ts"), /HarnessPlugins/);
});
