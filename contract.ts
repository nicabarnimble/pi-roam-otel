import { bool, int, map, nullable, obj, opt, Server, str } from "@earendil-works/pi-roam/v1";
import { otelPlugin } from "./plugin.ts";

export const FileSettings = obj({
  enabled: opt(bool()),
  endpoint: opt(str()),
  tracesEndpoint: opt(str()),
  serviceName: opt(str()),
  resourceAttributes: opt(map(str())),
  timeoutMs: opt(int({ min: 1, max: 30_000 })),
  includePayloads: opt(bool()),
});

/** The worker reads resolved settings at activation. There is deliberately no credentials field. */
export const TraceSettings = otelPlugin.remote("trace-settings", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { config: obj({
    endpoint: nullable(str()),
    serviceName: str(),
    resourceAttributes: map(str()),
    timeoutMs: int({ min: 1, max: 30_000 }),
    includePayloads: bool(),
  }) },
});
