import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { CompactionTask, defineExtension, GenerationTask, hook, ToolTask, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { TraceSettings } from "./contract.ts";
import { otelPlugin } from "./plugin.ts";
import { withHeaders } from "./src/config.ts";
import { createTracing } from "./src/extension.ts";

export default defineFacet((host) => {
  contribute(host, otelPlugin.id("tracing"), (own) => {
    const runtime = own.registry(WorkerRuntime);
    const settings = own.get(TraceSettings, {});
    let tracing: ReturnType<typeof createTracing> | undefined;
    own.open(async () => {
      const worker = runtime.value;
      const active = createTracing(worker.session, withHeaders(settings.config.value));
      const stop = () => active.shutdown();
      const unregister = worker.atEnd(stop);
      if (worker.ending) void stop();
      tracing = active;
      return { stop, unregister };
    }, async ({ stop, unregister }) => {
      tracing = undefined;
      try { await stop(); } finally { unregister(); }
    });
    own.contribute(HarnessPlugins, [defineExtension({
      name: otelPlugin.id("traces"),
      hooks: [
        hook(GenerationTask, {
          beforeRequest: (...args) => tracing?.generation.beforeRequest(...args),
          beforeProviderRequest: (...args) => tracing?.generation.beforeProviderRequest(...args),
          afterResponse: (...args) => tracing?.generation.afterResponse(...args),
          afterRun: (...args) => tracing?.generation.afterRun(...args),
          onRunEnd: (...args) => tracing?.generation.onRunEnd(...args),
        }),
        hook(ToolTask, {
          beforeTool: (...args) => tracing?.tools.beforeTool(...args),
          afterTool: (...args) => tracing?.tools.afterTool(...args),
        }),
        hook(CompactionTask, { beforeCompact: (...args) => tracing?.compaction.beforeCompact(...args) }),
      ],
    })]);
  });
});
