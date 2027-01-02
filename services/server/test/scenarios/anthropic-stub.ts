/**
 * A stand-in for the Anthropic Messages API, for the local stack only
 * (run-local.sh): the helper bot reaches it through ANTHROPIC_BASE_URL, so the
 * scenarios see AI replies without a key or a network call. It answers every
 * POST /v1/messages carrying the stub's key with `stub: <the last user text>`
 * and refuses anything else, the way the API refuses a wrong key. The key is
 * read from either header the API takes it in: `x-api-key`, or
 * `authorization` as a bearer token, which is how the SDK sends it.
 *
 *   ANTHROPIC_STUB_PORT   the port to listen on, on 127.0.0.1
 *   ANTHROPIC_STUB_KEY    the key the bot must send                (stub-key)
 */

import * as http from "node:http";

const PORT = Number(process.env.ANTHROPIC_STUB_PORT);
const KEY = process.env.ANTHROPIC_STUB_KEY || "stub-key";

type Body = { model?: string; messages?: { role: string; content: unknown }[] };

function lastUserText(body: Body): string {
  const last = body.messages?.at(-1);
  return last?.role === "user" && typeof last.content === "string" ? last.content : "";
}

/** The key a request carries, from `x-api-key` or from a bearer `authorization`. */
function keyOf(req: http.IncomingMessage): string | undefined {
  const own = req.headers["x-api-key"];
  if (typeof own === "string") return own;
  const bearer = req.headers.authorization;
  return bearer?.startsWith("Bearer ") ? bearer.slice("Bearer ".length) : undefined;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/messages") {
    send(res, 404, { type: "error", error: { type: "not_found_error", message: "stub: not found" } });
    return;
  }
  if (keyOf(req) !== KEY) {
    send(res, 401, { type: "error", error: { type: "authentication_error", message: "stub: invalid key" } });
    return;
  }
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
    const text = lastUserText(body);
    // Nothing from the request is logged: it is whatever the caller sent.
    console.log(`stub: answered a request of ${Number(body.messages?.length) || 0} messages`);
    send(res, 200, {
      id: `msg_stub_${Date.now()}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: `stub: ${text}` }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
});

if (!Number.isInteger(PORT) || PORT <= 0) throw new Error("ANTHROPIC_STUB_PORT is not a port");
server.listen(PORT, "127.0.0.1", () => console.log(`stub: listening on 127.0.0.1:${PORT}`));
