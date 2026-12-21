import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { GenerationHooks } from "@earendil-works/pi-roam/v1/worker";
import { resolvePublicConfig, withHeaders } from "../src/config.ts";
import { createTracing } from "../src/extension.ts";
import { collector, type Received } from "./collector.ts";

// Drive the exact callbacks registered by worker.ts without loading Roam's Node-26 CLI on Node 24.
const context = {} as Context; // The callbacks never read context or call back into Durable.
const api = (taskId: number, conversationId: number) =>
  ({ taskId, conversationId }) as Parameters<GenerationHooks["beforeRequest"]>[1];
const request: Parameters<GenerationHooks["beforeRequest"]>[0] = {
  messages: [{ role: "user", content: [{ type: "text", text: "raw-prompt-fixture" }], timestamp: 0 }],
};
const provider = { model: { id: "demo-model", provider: "demo-provider" }, payload: "raw-provider-fixture" } as
  Parameters<GenerationHooks["beforeProviderRequest"]>[0];
const response = {
  role: "assistant", api: "demo-api", provider: "demo-provider", model: "demo-model", timestamp: 0, stopReason: "stop",
  content: [{ type: "text", text: "raw-response-fixture" }],
  usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 12,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
} satisfies Parameters<GenerationHooks["afterResponse"]>[0];
const call = { type: "toolCall", name: "example", id: "call-1", arguments: { data: "raw-arguments-fixture" } } as const;
const result = { output: [{ type: "text" as const, text: "raw-tool-output-fixture" }] };
const summary = { reason: "answer", first: 1, answer: 2, last: 2 } as Parameters<GenerationHooks["afterRun"]>[0];
const end = (taskId: number) => ({ ...summary, kind: "answered", taskId }) as Parameters<GenerationHooks["onRunEnd"]>[0];

function trace(url: string, options?: Parameters<typeof createTracing>[2], includePayloads = false, timeoutMs = 3000) {
  const env = {
    OTEL_SERVICE_NAME: "roam-test", OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=test",
    OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20header-secret",
  };
  const config = resolvePublicConfig({ endpoint: `${url}/prefix`, includePayloads, timeoutMs }, env);
  return createTracing("session-test", withHeaders(config, env), options);
}

function run(tracer: ReturnType<typeof createTracing>, conversation = 1, task = 10) {
  const { generation, tools } = tracer;
  const generationApi = api(task, conversation);
  const toolApi = api(task + 1, conversation);
  assert.equal(generation.beforeRequest(request, generationApi, context), undefined);
  assert.equal(generation.beforeProviderRequest(provider, generationApi, context), undefined);
  assert.equal(generation.afterResponse(response, generationApi, context), undefined);
  assert.equal(tools.beforeTool(call, toolApi, context), undefined);
  assert.equal(tools.afterTool(call, result, toolApi, context), undefined);
  assert.equal(generation.afterRun(summary, generationApi, context), undefined);
  assert.equal(generation.onRunEnd(end(task), generationApi, context), undefined);
}

type KeyValue = { key: string; value: { stringValue?: string; intValue?: string; boolValue?: boolean } };
type WireSpan = {
  name: string; traceId: string; spanId: string; parentSpanId?: string; kind: number;
  startTimeUnixNano: string; endTimeUnixNano: string; attributes: KeyValue[]; events?: { name: string }[]; status?: { code: number };
};
type Payload = { resourceSpans: { resource: { attributes: KeyValue[] }; scopeSpans: { spans: WireSpan[] }[] }[] };
const decode = (requests: Received[]) => requests.flatMap(({ text }) => (JSON.parse(text) as Payload).resourceSpans);
const spans = (requests: Received[]) => decode(requests).flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans));
const attr = (attributes: KeyValue[], key: string) => attributes.find((pair) => pair.key === key)?.value;

test("1: exports session -> turn -> model/tool trees, OTLP JSON, and no payload or header secrets", async (t) => {
  const sink = await collector();
  t.after(sink.close);
  const tracer = trace(sink.url);
  const generationApi = api(10, 1);
  // Interleave a complete turn from another conversation while the first model is open.
  tracer.generation.beforeRequest(request, generationApi, context);
  run(tracer, 2, 20);
  tracer.generation.beforeProviderRequest(provider, generationApi, context);
  tracer.generation.afterResponse(response, generationApi, context);
  tracer.tools.beforeTool(call, api(11, 1), context);
  tracer.tools.afterTool(call, result, api(11, 1), context);
  tracer.generation.afterRun(summary, generationApi, context);
  tracer.generation.onRunEnd(end(10), generationApi, context);
  await tracer.shutdown();

  const recorded = spans(sink.requests);
  assert.equal(recorded.length, 7);
  const root = recorded.find(({ name }) => name === "pi.roam.session")!;
  assert.equal(root.parentSpanId, undefined);
  assert.equal(attr(root.attributes, "session.id")?.stringValue, "session-test");
  assert.equal(new Set(recorded.map(({ spanId }) => spanId)).size, recorded.length);
  const turns = recorded.filter(({ name }) => name === "pi.roam.turn");
  assert.deepEqual(turns.map((span) => attr(span.attributes, "gen_ai.conversation.id")?.stringValue).sort(), ["1", "2"]);
  for (const turn of turns) {
    assert.equal(turn.parentSpanId, root.spanId);
    assert.equal(turn.events?.[0]?.name, "pi.roam.answer_committed");
    const children = recorded.filter(({ parentSpanId }) => parentSpanId === turn.spanId);
    assert.deepEqual(children.map(({ name }) => name).sort(), ["pi.roam.model", "pi.roam.tool"]);
    const model = children.find(({ kind }) => kind === 3)!;
    assert.equal(attr(model.attributes, "gen_ai.request.model")?.stringValue, "demo-model");
    assert.equal(attr(model.attributes, "gen_ai.usage.input_tokens")?.intValue, "5");
    assert.equal(attr(children.find(({ kind }) => kind === 1)!.attributes, "gen_ai.tool.name")?.stringValue, "example");
  }
  for (const span of recorded) {
    assert.equal(span.traceId, root.traceId);
    assert.match(span.traceId, /^(?!0{32})[0-9a-f]{32}$/);
    assert.match(span.spanId, /^(?!0{16})[0-9a-f]{16}$/);
    assert.match(span.startTimeUnixNano, /^\d{19}$/);
    assert.match(span.endTimeUnixNano, /^\d{19}$/);
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    assert.ok(Math.abs(Number(BigInt(span.startTimeUnixNano) / 1_000_000n) - Date.now()) < 10_000);
    if (span.parentSpanId) {
      const parent = recorded.find(({ spanId }) => spanId === span.parentSpanId)!;
      assert.ok(BigInt(span.startTimeUnixNano) >= BigInt(parent.startTimeUnixNano));
      assert.ok(BigInt(span.endTimeUnixNano) <= BigInt(parent.endTimeUnixNano));
    }
  }
  for (const { path, method, headers, text } of sink.requests) {
    assert.equal(method, "POST");
    assert.equal(path, "/prefix/v1/traces");
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers.authorization, "Bearer header-secret");
    assert.doesNotMatch(text, /raw-(prompt|response|provider|arguments|tool-output)-fixture|header-secret/i);
  }
  for (const { resource } of decode(sink.requests)) {
    assert.equal(attr(resource.attributes, "service.name")?.stringValue, "roam-test");
    assert.equal(attr(resource.attributes, "deployment.environment.name")?.stringValue, "test");
  }
});

for (const successorFails of [false, true]) {
  test(`1: one turn across generation handover (${successorFails ? "failure before request" : "model -> tool -> model"})`, async (t) => {
    const sink = await collector();
    t.after(sink.close);
    const tracer = trace(sink.url);
    const { generation, tools } = tracer;
    const first = api(10, 1);
    const successor = api(12, 1);
    generation.beforeRequest(request, first, context);
    generation.afterResponse({ ...response, stopReason: "toolUse", content: [call] }, first, context);
    tools.beforeTool(call, api(11, 1), context);
    tools.afterTool(call, result, api(11, 1), context);
    if (successorFails) {
      generation.onRunEnd({ kind: "unanswered", reason: "no_model", taskId: successor.taskId }, successor, context);
    } else {
      generation.beforeRequest(request, successor, context);
      generation.beforeProviderRequest(provider, successor, context);
      generation.afterResponse(response, successor, context);
      generation.afterRun(summary, successor, context);
      generation.onRunEnd(end(successor.taskId), successor, context);
    }
    await tracer.shutdown();

    const recorded = spans(sink.requests);
    const turns = recorded.filter(({ name }) => name === "pi.roam.turn");
    assert.equal(turns.length, 1);
    const [turn] = turns;
    assert.ok(turn);
    assert.equal(turn.status?.code, successorFails ? 2 : 1);
    assert.equal(attr(turn.attributes, "pi.roam.run_outcome")?.stringValue, successorFails ? "unanswered" : "answered");
    assert.equal(attr(turn.attributes, "pi.roam.run_reason")?.stringValue, successorFails ? "no_model" : "answer");
    assert.equal(attr(turn.attributes, "pi.roam.incomplete"), undefined);
    assert.equal(turn.events?.[0]?.name, successorFails ? undefined : "pi.roam.answer_committed");
    assert.deepEqual(recorded.filter(({ parentSpanId }) => parentSpanId === turn.spanId).map(({ name }) => name),
      successorFails ? ["pi.roam.model", "pi.roam.tool"] : ["pi.roam.model", "pi.roam.tool", "pi.roam.model"]);
  });
}

test("1: payload opt-in is bounded; provider bodies and transport headers stay out", async (t) => {
  const sink = await collector();
  t.after(sink.close);
  const tracer = trace(sink.url, undefined, true);
  run(tracer);
  tracer.generation.beforeRequest({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(30_000) }], timestamp: 0 }] }, api(30, 2), context);
  tracer.generation.afterResponse(response, api(30, 2), context);
  tracer.compaction.beforeCompact({ reason: "threshold", entries: [], messages: [], firstKept: summary.first }, api(30, 1), context);
  await tracer.shutdown();
  const body = sink.requests.map(({ text }) => text).join("");
  for (const marker of ["raw-prompt-fixture", "raw-response-fixture", "raw-arguments-fixture", "raw-tool-output-fixture"])
    assert.ok(body.includes(marker), marker);
  assert.doesNotMatch(body, /raw-provider-fixture|header-secret|x{257}/);
  assert.ok(spans(sink.requests).some(({ name }) => name === "pi.roam.compaction.prepare"));
});

for (const status of [503, 0]) {
  test(`2: ${status ? "HTTP 503" : "stopped collector"} warnings are bounded and rate-limited; hooks stay synchronous`, async (t) => {
    const sink = await collector((reply) => { reply.writeHead(503); reply.end("raw-error-body-fixture"); });
    t.after(sink.close);
    if (!status) await sink.close();
    const warnings: string[] = [];
    const tracer = trace(sink.url, { batchSize: 1, warn: (line) => warnings.push(line) });
    for (let i = 1; i <= 3; i++) run(tracer, i, i * 10);
    await tracer.flush();
    run(tracer, 8, 80);
    await tracer.shutdown();
    assert.deepEqual(warnings, [status ? "nicabar.otel: trace export failed (HTTP 503)" : "nicabar.otel: trace export unavailable"]);
    if (status) assert.ok(sink.requests.length > 1);
  });
}

test("2: hanging collector times out without delaying later hooks", { timeout: 4000 }, async (t) => {
  const sink = await collector(() => {});
  t.after(sink.close);
  const warnings: string[] = [];
  const tracer = trace(sink.url, { warn: (line) => warnings.push(line) }, false, 500);
  run(tracer);
  const draining = tracer.flush();
  run(tracer, 2, 20);
  assert.deepEqual(warnings, []);
  await draining;
  assert.deepEqual(warnings, ["nicabar.otel: trace export timed out"]);
  await tracer.shutdown();
});

test("2: queue stays bounded and warning callback failures cannot escape a hook", async (t) => {
  const sink = await collector();
  t.after(sink.close);
  let warnings = 0;
  const tracer = trace(sink.url, { maxQueue: 4, batchSize: 2, warn: () => { warnings++; throw new Error("test"); } });
  for (let i = 1; i <= 30; i++) run(tracer, i, i * 10);
  await tracer.shutdown();
  assert.equal(warnings, 1);
  assert.equal(spans(sink.requests).length, 4);
});

test("3: shutdown flushes unfinished work, clears the timer, and is permanently inert", async (t) => {
  const sink = await collector();
  t.after(sink.close);
  const tracer = trace(sink.url, { delayMs: 80 });
  tracer.generation.beforeRequest(request, api(10, 1), context);
  tracer.tools.beforeTool(call, api(11, 1), context);
  const stopping = tracer.shutdown();
  assert.equal(tracer.shutdown(), stopping);
  run(tracer, 2, 20); // while a send is in flight
  await stopping;
  assert.deepEqual(spans(sink.requests).map(({ name }) => name).sort(), ["pi.roam.model", "pi.roam.session", "pi.roam.tool", "pi.roam.turn"]);
  const size = sink.requests.length;
  run(tracer, 3, 30);
  await tracer.flush();
  await sleep(100);
  assert.equal(sink.requests.length, size);
});

test("3: shutdown also bounds a stuck send by its own deadline", { timeout: 1500 }, async (t) => {
  const sink = await collector(() => {});
  t.after(sink.close);
  const tracer = trace(sink.url, { shutdownMs: 60 }, false, 10_000);
  run(tracer);
  await tracer.shutdown();
  const size = sink.requests.length;
  run(tracer);
  await tracer.flush();
  assert.equal(sink.requests.length, size);
});
