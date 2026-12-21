// Optional: exercise the actual facets against the public in-process Roam test harness.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, type TestHarness, type TestServer, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall, LiveDoc, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { collector } from "./collector.ts";

test("keeps one turn per real Durable run across generation handovers, including early failure", { timeout: 45_000 }, async (t) => {
  const plugin = resolve(process.env.PI_ROAM_OTEL_PLUGIN_DIR ?? ".");
  const sink = await collector();
  const admin = await mkdtemp(join(tmpdir(), "roam-otel-test-"));
  let server: TestServer | undefined;
  let harness: TestHarness | undefined;
  t.after(async () => {
    try { await harness?.close(context); }
    finally {
      try { await server?.close(context); }
      finally { await sink.close(); await rm(admin, { recursive: true, force: true }); }
    }
  });
  await writeFile(join(admin, "nicabar.otel.json"), JSON.stringify({ endpoint: sink.url, serviceName: "roam-facet-test" }), { mode: 0o600 });
  server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], bases: "installed", admin: { folder: admin } }, context);
  harness = await testHarness(server, { plugins: [plugin] }, context);
  const { durable } = await harness.harness(context);
  const conversation = await durable.root(context);
  const live = () => durable.snapshot(LiveDoc, conversation.id, context);
  const toolCall = fauxAssistantMessage([fauxToolCall("codemode", { code: "return 'integration-tool-fixture';" })], { stopReason: "toolUse" });
  const taskIds: number[] = [];
  const track = (message: typeof toolCall) => async () => {
    const taskId = (await live())?.run?.taskId;
    assert.ok(taskId);
    taskIds.push(taskId);
    return message;
  };
  harness.respond([track(toolCall), track(fauxAssistantMessage([fauxText("integration-answer-fixture")]))]);
  assert.equal((await harness.ask("integration-input-fixture", context)).status, "done");
  assert.equal(harness.results()[0]?.isError, false);
  assert.equal(new Set(taskIds).size, 2, "the tool round handed the run to a new generation");

  const { model } = await conversation.agent(context);
  assert.ok(model);
  harness.respond([async () => {
    const reply = await track(toolCall)();
    // The first request already holds its model; the successor fails lookup before beforeRequest.
    await conversation.configure({ model: { ...model, modelId: "missing-integration-model" } }, context);
    return reply;
  }]);
  const failed = await harness.ask("integration-input-fixture", context);
  assert.equal(failed.status, "unanswered");
  assert.equal(failed.reason, "no_model");
  const failure = (await live())?.runFailure;
  assert.ok(failure);
  assert.equal(taskIds.length, 3, "the failed run issued only its first model request");
  assert.notEqual(failure.taskId, taskIds[2], "the unseen successor ended the failed run");

  const { value: worker } = await harness.host.registry(WorkerRuntime, context);
  worker.end();
  for (let i = 0; i < 100 && !sink.requests.some(({ text }) => text.includes('"pi.roam.session"')); i++) await sleep(20);
  assert.ok(sink.requests.some(({ text }) => text.includes('"pi.roam.session"')), "worker end flushed the session span");
  await harness.close(context);

  const posts = sink.requests.map(({ text }) => text).join("\n");
  assert.match(posts, /roam-facet-test/);
  assert.doesNotMatch(posts, /integration-(input|answer|tool)-fixture/);
  const found = sink.requests.flatMap(({ text }) => (JSON.parse(text) as {
    resourceSpans: { scopeSpans: { spans: {
      name: string; parentSpanId?: string; spanId: string; traceId: string; status?: { code: number };
      attributes: { key: string; value: { stringValue?: string } }[];
    }[] }[] }[];
  }).resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)));
  const session = found.find(({ name }) => name === "pi.roam.session");
  assert.ok(session);
  const turns = found.filter(({ name }) => name === "pi.roam.turn");
  assert.equal(turns.length, 2);
  for (const [index, turn] of turns.entries()) {
    assert.equal(turn.parentSpanId, session.spanId);
    assert.equal(turn.status?.code, index === 0 ? 1 : 2);
    const attributes = Object.fromEntries(turn.attributes.map(({ key, value }) => [key, value]));
    assert.equal(attributes["pi.roam.run_outcome"]?.stringValue, index === 0 ? "answered" : "unanswered");
    assert.equal(attributes["pi.roam.run_reason"]?.stringValue, index === 0 ? "answer" : "no_model");
    assert.equal(attributes["pi.roam.incomplete"], undefined);
    assert.deepEqual(found.filter(({ parentSpanId }) => parentSpanId === turn.spanId).map(({ name, traceId }) => {
        assert.equal(traceId, session.traceId);
        return name;
      }), index === 0 ? ["pi.roam.model", "pi.roam.tool", "pi.roam.model"] : ["pi.roam.model", "pi.roam.tool"]);
  }
});
