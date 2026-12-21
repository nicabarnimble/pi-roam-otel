import { performance } from "node:perf_hooks";
import type { TraceConfig } from "./config.ts";

export type Attributes = Readonly<Record<string, string | number | boolean>>;
type KeyValue = { key: string; value: { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean } };

function attributes(values: Attributes): KeyValue[] {
  return Object.entries(values).map(([key, value]) => ({
    key,
    value: typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value }
      : Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value },
  }));
}

export type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 1 | 3;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attributes;
  failed?: boolean;
  events?: readonly { name: string; timeUnixNano: string; attributes: Attributes }[];
};

function body(config: TraceConfig, batch: Span[]): string {
  return JSON.stringify({ resourceSpans: [{
    resource: { attributes: attributes({ ...config.resourceAttributes, "service.name": config.serviceName }) },
    scopeSpans: [{ scope: { name: "nicabar.otel" }, spans: batch.map(({ failed, events, ...span }) => ({
      ...span,
      attributes: attributes(span.attributes),
      ...(failed === undefined ? {} : { status: { code: failed ? 2 : 1 } }),
      ...(events?.length ? { events: events.map((event) => ({ ...event, attributes: attributes(event.attributes) })) } : {}),
    })) }],
  }] });
}

export type ExporterOptions = {
  maxQueue?: number;
  batchSize?: number;
  delayMs?: number;
  warningIntervalMs?: number;
  shutdownMs?: number;
  warn?: (line: string) => void;
};

/** One HTTP request at a time. The hook path only enqueues; failed batches are dropped, never retried. */
export function createExporter(config: TraceConfig, options: ExporterOptions = {}) {
  const { maxQueue = 256, batchSize = 64, delayMs = 200, warningIntervalMs = 30_000,
    shutdownMs = 1000, warn = console.warn } = options;
  const { endpoint } = config;
  const queue: Span[] = [];
  const closing = new AbortController();
  let sending = 0;
  let overflow = false;
  let accepting = endpoint !== null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let draining: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  let lastWarning = -Infinity;

  function warning(message: string) {
    const now = performance.now();
    if (now - lastWarning < warningIntervalMs) return;
    lastWarning = now;
    // No input data, request URL, exception, headers, or response body may enter these messages.
    try { warn(`nicabar.otel: ${message}`); } catch { /* Diagnostics must not fail a hook. */ }
  }

  function warnOnOverflow() {
    if (!overflow) return;
    overflow = false;
    warning("trace queue full; dropping spans");
  }

  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  async function send(target: string, batch: Span[]) {
    const timeout = new AbortController();
    const deadline = setTimeout(() => timeout.abort(), config.timeoutMs);
    deadline.unref();
    try {
      const response = await fetch(target, {
        method: "POST",
        headers: { ...config.headers, "content-type": "application/json" },
        body: body(config, batch),
        redirect: "error",
        signal: AbortSignal.any([timeout.signal, closing.signal]),
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok) warning(`trace export failed (HTTP ${response.status})`);
    } catch {
      if (!closing.signal.aborted) warning(timeout.signal.aborted ? "trace export timed out" : "trace export unavailable");
    } finally {
      clearTimeout(deadline);
    }
  }

  function schedule() {
    if (accepting && queue.length && !draining && !timer) {
      timer = setTimeout(() => void flush(), delayMs);
      timer.unref();
    }
  }

  function flush(): Promise<void> {
    clearTimer();
    if (draining) return draining;
    if (endpoint === null || !queue.length || closing.signal.aborted) return Promise.resolve();
    const target = endpoint;
    draining = (async () => {
      while (queue.length && !closing.signal.aborted) {
        warnOnOverflow();
        const batch = queue.splice(0, batchSize);
        sending = batch.length;
        await send(target, batch);
        sending = 0;
      }
      warnOnOverflow();
    })().finally(() => {
      draining = undefined;
      schedule();
    });
    return draining;
  }

  return {
    enqueue(span: Span): void {
      if (!accepting) return;
      if (queue.length + sending >= maxQueue) {
        // Keep the newest completed spans (including the eventual turn/session parents) when possible.
        overflow = true;
        if (!queue.length) return;
        queue.shift();
      }
      queue.push(span);
      schedule();
    },
    flush,
    shutdown(): Promise<void> {
      if (stopped) return stopped;
      accepting = false;
      const deadline = setTimeout(() => {
        queue.length = 0;
        closing.abort();
      }, shutdownMs);
      deadline.unref();
      stopped = (async () => {
        await flush();
        while (queue.length && !closing.signal.aborted) await flush();
      })().finally(() => {
        clearTimeout(deadline);
        closing.abort();
      });
      return stopped;
    },
  };
}
