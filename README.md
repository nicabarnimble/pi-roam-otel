# Pi Roam OpenTelemetry traces

`nicabar.otel` exports **plugin-owned** session, turn, model, and tool spans to an OTLP/HTTP JSON collector. It has no runtime npm dependencies and does not run an OpenTelemetry SDK in the worker.

## Install

Installing and running this plugin in Pi Roam requires **Node 26.15.1 or later**, matching Roam's runtime guard (`apps/roam/src/minimum-node.ts`) and this package's `engines.node`. The standalone exporter and unit tests run on **Node 24 or later** without loading Roam.

```sh
# Set OTEL_* in the environment that launches the Pi, not in a shell opened after it starts.
pi-roam start
pi-roam plugin install /path/to/pi-roam-otel --yes
pi-roam plugin list
```

Alternatively place the repository in the Pi's plugin directory and run `pi-roam apply`. `pi-roam plugin off nicabar.otel` unloads the facets without uninstalling them; `pi-roam plugin on nicabar.otel` enables them again. Restart the background Pi to pick up changes to its launch environment.

## Configure

Tracing is inert until an endpoint is configured. The `tracesEndpoint` value is the **exact** POST URL; a general `endpoint` is a base URL and gets `/v1/traces` appended (including after an existing path prefix). Only HTTP(S) URLs without user info, query strings, or fragments are accepted. Use HTTPS for remote collectors and send authentication through the headers variable, not the URL. The exporter does not follow redirects.

| Environment variable | Purpose |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | General OTLP/HTTP base URL. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Exact trace URL; wins over the general environment endpoint. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Comma-separated `key=value` pairs; percent-encode separators in values. The worker sends them only to the origin (scheme, host, port) of the effective environment endpoint. File-only endpoints, cross-origin overrides, and HTTPS-to-HTTP overrides receive no environment headers. |
| `OTEL_SERVICE_NAME` | Trace resource `service.name`; default `pi-roam` if no service name is configured. |
| `OTEL_RESOURCE_ATTRIBUTES` | Comma-separated resource `key=value` pairs, with percent decoding. Do not put secrets here. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Per-request timeout in milliseconds; defaults to 10,000, capped at 30,000. |

Optional `nicabar.otel.json` in the Pi's config directory (or device config) accepts JSON with comments. For example, to use the environment endpoint with a file-specific service name:

```json
{
  "enabled": true,
  "serviceName": "pi-roam",
  "timeoutMs": 2000,
  "resourceAttributes": { "deployment.environment.name": "development" },
  "includePayloads": false
}
```

The file also accepts `endpoint` and `tracesEndpoint`. A file endpoint overrides the environment endpoints; if both file fields are present, `tracesEndpoint` wins. An invalid selected URL turns off exporting instead of falling back to another destination. File resource keys override their environment counterparts; the explicit service name (file, then environment) wins over the `service.name` resource attribute. The Pi's file layer overrides the device layer. `enabled: false` disables export even when the environment has a URL. The server resolves and serves **non-secret** settings to session workers; header values are never part of the file or contract. Running worker facets take a settings snapshot at activation; restart the workers/Pi to pick up file edits.

## Privacy, lifecycle, and limits

- `includePayloads` defaults to `false`. Prompts, model response bodies, tool arguments, tool outputs, and diagnostics are not exported by default. Metadata includes the session/conversation identifiers, provider/model/tool names, outcome, timing, token counts when available, and configured resource labels.
- Turning `includePayloads` on exports bounded previews. Those previews can contain sensitive data, including secrets present in a conversation or tool result. The exporter never adds its transport headers or raw provider HTTP bodies to spans. Collector warnings contain only fixed text or a numeric HTTP status, never endpoint URLs, header values, or response bodies.
- Hooks enqueue without waiting for HTTP. One request is in flight at a time; the queue is bounded, failed batches are dropped without a retry, and failure warnings are rate-limited. Worker end or facet unload stops accepting hooks and attempts to flush for up to one second. Hard termination cannot guarantee a flush.
- Stock Roam does not expose `ServerOptions.telemetry` or the live harness's `HarnessOptions.telemetry` to plugin facets. This release uses worker-side `HarnessPlugins` Durable hooks, not native telemetry capture. Its session span covers the facet's observation window, not the persisted session across worker restarts. Turns cover observed generation runs; tool/model spans use visible hook boundaries, including synthesized completion spans when the start wasn't observed. Compaction reports preparation only. These plugin-owned parent IDs are consistent within a worker's observed session, not propagated native Roam trace IDs.

## Test

```sh
npm test  # Node >=24 from a checkout; no Roam install needed; uses a real loopback OTLP receiver
```

The additional `test/roam.integration.ts` loads both facets in Roam's public **in-process** `testServer` / `testHarness`, drives a faux-model tool run, and ends the worker to check flushing. Run it with the matching Roam package resolvable, or from a prepared Roam checkout (workspace dependencies installed, model data hydrated, workspace packages built): copy `test/roam.integration.ts` and `test/collector.ts` into a directory in that checkout, set `PI_ROAM_OTEL_PLUGIN_DIR` to this repository, then invoke `node --conditions=source --test <copied-test-path>`. Omit `--conditions=source` with the installed package. The in-process check does not start or exercise the live Roam CLI or its worker fork.
