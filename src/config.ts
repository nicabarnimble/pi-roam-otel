export type FileConfig = {
  enabled?: boolean;
  endpoint?: string;
  tracesEndpoint?: string;
  serviceName?: string;
  resourceAttributes?: Record<string, string>;
  timeoutMs?: number;
  includePayloads?: boolean;
};

/** The complete wire contract contains no headers or other credentials. */
export type PublicConfig = {
  endpoint: string | null;
  serviceName: string;
  resourceAttributes: Record<string, string>;
  timeoutMs: number;
  includePayloads: boolean;
};

export type TraceConfig = PublicConfig & { headers: Readonly<Record<string, string>> };
type Env = Readonly<Record<string, string | undefined>>;

const MAX_LIST_LENGTH = 8192;
const MAX_ENTRIES = 32;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const TRANSPORT_HEADERS = new Set([
  "connection", "content-encoding", "content-length", "content-type", "expect", "host",
  "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 256) : undefined;
}

/** Split before decoding so escaped delimiters remain part of the value. Ignore malformed entries. */
function pairs(input: string | undefined): [string, string][] {
  if (!input || input.length > MAX_LIST_LENGTH) return [];
  return input.split(",", MAX_ENTRIES).flatMap((pair): [string, string][] => {
    const equal = pair.indexOf("=");
    if (equal <= 0) return [];
    try {
      return [[decodeURIComponent(pair.slice(0, equal).trim()), decodeURIComponent(pair.slice(equal + 1).trim())]];
    } catch {
      return [];
    }
  });
}

function endpoint(value: string | undefined, base: boolean): URL | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
      return null;
    if (base) url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/traces`;
    return url;
  } catch {
    return null;
  }
}

export function resolvePublicConfig(file: FileConfig = {}, env: Env = process.env): PublicConfig {
  const traces = file.tracesEndpoint ?? (file.endpoint === undefined ? env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT : undefined);
  const target = traces ?? file.endpoint ?? env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const timeout = file.timeoutMs ?? Number(env.OTEL_EXPORTER_OTLP_TIMEOUT ?? "10000");
  const resourceAttributes: Record<string, string> = Object.create(null);
  const put = ([key, value]: [string, string]) => {
    if (/^[\w.-]{1,128}$/.test(key) && key !== "__proto__" && key !== "constructor" && key !== "prototype")
      resourceAttributes[key] = value.slice(0, 256);
  };
  pairs(env.OTEL_RESOURCE_ATTRIBUTES).forEach(put);
  Object.entries(file.resourceAttributes ?? {}).slice(0, MAX_ENTRIES).forEach(put);
  const serviceName = text(file.serviceName) ?? text(env.OTEL_SERVICE_NAME) ?? text(resourceAttributes["service.name"]) ?? "pi-roam";
  delete resourceAttributes["service.name"];
  return {
    endpoint: file.enabled === false ? null : (endpoint(target, traces === undefined)?.href ?? null),
    serviceName,
    resourceAttributes,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.max(1, Math.min(30_000, Math.floor(timeout))) : 10_000,
    includePayloads: file.includePayloads === true,
  };
}

/** Keep secrets in the exporting worker's environment, never in the server contract. */
export function withHeaders(config: PublicConfig, env: Env = process.env): TraceConfig {
  const headers: Record<string, string> = Object.create(null);
  // Bind credentials to the effective environment collector, even when file settings choose the destination.
  const envOrigin = endpoint(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT, false)?.origin;
  if (envOrigin === undefined || URL.parse(config.endpoint ?? "")?.origin !== envOrigin) return { ...config, headers };
  for (const [key, value] of pairs(env.OTEL_EXPORTER_OTLP_HEADERS)) {
    const lower = key.toLowerCase();
    if (TOKEN.test(key) && !TRANSPORT_HEADERS.has(lower) && /^[\x20-\x7e]*$/.test(value)) headers[lower] = value;
  }
  return { ...config, headers };
}
