import { randomBytes } from "node:crypto";
import type { CompactionHooks, GenerationHooks, ToolHooks } from "@earendil-works/pi-roam/v1/worker";
import type { TraceConfig } from "./config.ts";
import { type Attributes, createExporter, type ExporterOptions, type Span } from "./otlp.ts";

type OpenSpan = Omit<Span, "endTimeUnixNano" | "attributes"> & { attributes: Record<string, string | number | boolean> };
type Turn = { span: OpenSpan; model?: { taskId: number; span: OpenSpan }; tools: Map<number, OpenSpan> };
const MAX_TURNS = 64;
const MAX_TOOLS = 32;

function id(bytes: number): string {
  let value: string;
  do value = randomBytes(bytes).toString("hex"); while (!/[1-9a-f]/.test(value));
  return value;
}

/** Opt-in preview, limited before serialization; never used for an HTTP payload or transport headers. */
function preview(input: unknown): string {
  let budget = 64;
  function visit(value: unknown, depth: number): unknown {
    if (--budget < 0) return "[truncated]";
    if (typeof value === "string") return value.slice(0, 256);
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (typeof value !== "object" || depth === 0) return "[omitted]";
    if (Array.isArray(value)) return value.slice(0, 8).map((item: unknown) => visit(item, depth - 1));
    return Object.fromEntries(Object.keys(value).slice(0, 8).map((key) => [
      key.slice(0, 64), visit(Object.getOwnPropertyDescriptor(value, key)?.value, depth - 1),
    ]));
  }
  try { return JSON.stringify(visit(input, 5)).slice(0, 2048); } catch { return "[unavailable]"; }
}

/** A session span covers this worker/facet's observation window, not the persisted Roam session lifetime. */
export function createTracing(sessionId: string, config: TraceConfig, options?: ExporterOptions) {
  const exporter = createExporter(config, options);
  const epoch = BigInt(Date.now()) * 1_000_000n;
  const monotonic = process.hrtime.bigint();
  const now = () => String(epoch + process.hrtime.bigint() - monotonic);
  let active = config.endpoint !== null;
  let stopped: Promise<void> | undefined;
  let session: OpenSpan | undefined;
  const turns = new Map<number, Turn>();

  function start(name: string, parent?: OpenSpan, kind: Span["kind"] = 1, attributes: OpenSpan["attributes"] = {}): OpenSpan {
    return { name, kind, startTimeUnixNano: now(), traceId: parent?.traceId ?? id(16), spanId: id(8),
      ...(parent ? { parentSpanId: parent.spanId } : {}), attributes };
  }

  function finish(span: OpenSpan, extra?: Attributes, failed?: boolean) {
    exporter.enqueue({ ...span, endTimeUnixNano: now(), failed, attributes: { ...span.attributes, ...extra } });
  }

  function root() {
    return session ??= start("pi.roam.session", undefined, 1, { "session.id": sessionId.slice(0, 128) });
  }

  function finishTurn(turn: Turn, attributes: Attributes, failed?: boolean) {
    const incomplete = { "pi.roam.incomplete": true };
    if (turn.model) finish(turn.model.span, incomplete);
    for (const span of turn.tools.values()) finish(span, incomplete);
    finish(turn.span, attributes, failed);
  }

  // A conversation's run can hand over to a new generation after tools or onYield. Only onRunEnd closes it.
  function turnFor(conversation: number): Turn | undefined {
    const existing = turns.get(conversation);
    if (existing) return existing;
    if (turns.size >= MAX_TURNS) return;
    const turn = { span: start("pi.roam.turn", root(), 1, { "gen_ai.conversation.id": String(conversation) }),
      tools: new Map<number, OpenSpan>() };
    turns.set(conversation, turn);
    return turn;
  }

  const generation: Pick<GenerationHooks, "beforeRequest" | "beforeProviderRequest" | "afterResponse" | "afterRun" | "onRunEnd"> = {
    beforeRequest({ messages }, api) {
      if (!active) return;
      const turn = turnFor(api.conversationId);
      if (!turn) return;
      if (turn.model) finish(turn.model.span, { "pi.roam.incomplete": true });
      const span = start("pi.roam.model", turn.span, 3, { "gen_ai.operation.name": "chat" });
      turn.model = { taskId: api.taskId, span };
      if (config.includePayloads) span.attributes["gen_ai.input.messages"] = preview(messages);
    },
    beforeProviderRequest({ model }, api) {
      if (!active) return;
      const attempt = turns.get(api.conversationId)?.model;
      if (!attempt || attempt.taskId !== api.taskId) return;
      attempt.span.attributes["gen_ai.provider.name"] = model.provider.slice(0, 128);
      attempt.span.attributes["gen_ai.request.model"] = model.id.slice(0, 128);
    },
    afterResponse(message, api) {
      if (!active) return;
      const turn = turnFor(api.conversationId);
      if (!turn) return;
      const attempt = turn.model?.taskId === api.taskId ? turn.model : undefined;
      const model = attempt?.span ?? start("pi.roam.model", turn.span, 3, {
        "gen_ai.operation.name": "chat", "pi.roam.missing_start": true,
      });
      if (attempt) turn.model = undefined;
      model.attributes["gen_ai.provider.name"] ??= message.provider.slice(0, 128);
      model.attributes["gen_ai.request.model"] ??= message.model.slice(0, 128);
      if (config.includePayloads) model.attributes["gen_ai.output.messages"] = preview(message.content);
      finish(model, {
        "gen_ai.response.model": (message.responseModel ?? message.model).slice(0, 128),
        "pi.roam.stop_reason": message.stopReason,
        ...(Number.isSafeInteger(message.usage.input) ? { "gen_ai.usage.input_tokens": message.usage.input } : {}),
        ...(Number.isSafeInteger(message.usage.output) ? { "gen_ai.usage.output_tokens": message.usage.output } : {}),
      }, message.stopReason === "error" || undefined);
    },
    afterRun(summary, api) {
      if (!active) return;
      const turn = turns.get(api.conversationId);
      if (turn) {
        turn.span.events = [{ name: "pi.roam.answer_committed", timeUnixNano: now(), attributes: { reason: summary.reason } }];
      }
    },
    onRunEnd(end, api) {
      if (!active) return;
      const turn = turns.get(api.conversationId);
      if (!turn) return;
      turns.delete(api.conversationId);
      finishTurn(turn, { "pi.roam.run_outcome": end.kind, "pi.roam.run_reason": end.reason }, end.kind === "unanswered");
    },
  };

  const tools: ToolHooks = {
    beforeTool(call, api) {
      if (!active) return;
      const turn = turnFor(api.conversationId);
      if (!turn || turn.tools.has(api.taskId) || turn.tools.size >= MAX_TOOLS) return;
      const span = start("pi.roam.tool", turn.span, 1, { "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": call.name.slice(0, 128) });
      if (config.includePayloads) span.attributes["gen_ai.tool.call.arguments"] = preview(call.arguments);
      turn.tools.set(api.taskId, span);
    },
    afterTool(call, result, api) {
      if (!active) return;
      const turn = turnFor(api.conversationId);
      if (!turn) return;
      const span = turn.tools.get(api.taskId) ?? start("pi.roam.tool", turn.span, 1, {
        "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": call.name.slice(0, 128), "pi.roam.missing_start": true,
      });
      turn.tools.delete(api.taskId);
      if (config.includePayloads) {
        span.attributes["gen_ai.tool.call.result"] = preview(result.output ?? result.structuredOutput);
      }
      finish(span, undefined, result.isError || undefined);
    },
  };

  const compaction: CompactionHooks = {
    beforeCompact(input, api) {
      if (!active) return;
      // Only the preparation hook is visible; do not pretend to time the compaction request.
      finish(start("pi.roam.compaction.prepare", turns.get(api.conversationId)?.span ?? root(), 1), { reason: input.reason });
    },
  };

  return {
    generation, tools, compaction,
    flush: exporter.flush,
    shutdown(): Promise<void> {
      if (stopped) return stopped;
      active = false;
      for (const turn of turns.values()) finishTurn(turn, { "pi.roam.incomplete": true });
      turns.clear();
      if (session) finish(session);
      session = undefined;
      return stopped = exporter.shutdown();
    },
  };
}
