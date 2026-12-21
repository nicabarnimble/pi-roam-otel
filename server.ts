import { allow, constant, contribute, defineFacet, deny } from "@earendil-works/pi-roam/v1";
import { configFile, ConfigFiles, defineConfigFile, type LayerRead } from "@earendil-works/pi-roam/v1/server";
import { FileSettings, TraceSettings } from "./contract.ts";
import { otelPlugin } from "./plugin.ts";
import { type FileConfig, resolvePublicConfig } from "./src/config.ts";

const reporter = otelPlugin.id("config-report");
const file = defineConfigFile({
  name: "nicabar.otel.json",
  format: "jsonc",
  schema: FileSettings,
  display: {},
  reporters: [reporter],
});

function read(layer: LayerRead<FileConfig>): FileConfig {
  return (layer.kind === "read" ? layer.value : layer.kind === "unreadable" ? layer.held?.value : undefined) ?? {};
}

export default defineFacet((host, self) => {
  self.contribute(ConfigFiles, [file]);
  contribute(host, reporter, (own) => {
    const config = configFile(own, file);
    own.on(own.follow(config.attach), ({ value }) => {
      config.report({ generation: value.generation, reporter, entries: [] });
    });
  });
  host.serve(TraceSettings, (_params, _principal, _admitted, own) => {
    const state = own.follow(configFile(own, file).attach);
    return { config: own.derive([state], ([value]) => {
      const admin = read(value.layers.admin);
      const pi = read(value.layers.pi);
      const merged = { ...admin, ...pi, resourceAttributes: { ...admin.resourceAttributes, ...pi.resourceAttributes } };
      if (pi.endpoint !== undefined && pi.tracesEndpoint === undefined) delete merged.tracesEndpoint;
      return resolvePublicConfig(merged);
    }) };
  }, { admit: (_params, principal) => constant(principal.kind === "worker" ? allow({}) : deny("worker only")) });
});
