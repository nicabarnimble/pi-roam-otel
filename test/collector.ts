import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";

export type Received = { path: string | undefined; method: string | undefined; headers: IncomingHttpHeaders; text: string };

export async function collector(reply: (response: ServerResponse) => void = (response) => response.end("{}")) {
  const requests: Received[] = [];
  const server = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let text = "";
    try { for await (const chunk of request) text += chunk; } catch { return; }
    requests.push({ path: request.url, method: request.method, headers: request.headers, text });
    reply(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("missing collector port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
