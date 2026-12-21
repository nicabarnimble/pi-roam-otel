# Changelog

## [0.1.0]

- Export OTLP/HTTP JSON traces for sessions, turns, model calls, and tool calls observed through Pi Roam's Durable worker hooks.
- Add bounded batching, request deadlines, rate-limited diagnostics, and best-effort flush on worker end or facet unload.
- Add environment and optional Pi config file settings, with payload capture off by default and headers kept in the worker environment.
- Verify transport, trace hierarchy, privacy, failure handling and shutdown against loopback collectors; include a Roam facet integration test.
