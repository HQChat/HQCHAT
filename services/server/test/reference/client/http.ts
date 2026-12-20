import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** A non-2xx answer from the server: its status and the `error` code it named. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** One answer, as read off the wire. */
interface Answer {
  status: number;
  text: string;
}

/**
 * Sends one request on a connection of its own (`agent: false`), closed
 * after the answer. A pooled connection could be one the server is closing
 * for idling: its keep-alive is 5 s, and building a v3 identity keeps a test
 * process busy about that long, so the request went out on a socket the
 * server had already let go of (UND_ERR_SOCKET or ECONNRESET, depending on
 * which side saw it first). A POST can't be resent safely once the server may
 * have read it, so no connection is reused instead.
 */
function send(url: URL, method: string, headers: Record<string, string>, body: string | undefined): Promise<Answer> {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, agent: false, timeout: 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

/** Sends a JSON request and returns the parsed body; throws ApiError on a non-2xx. */
export async function requestJson<T = Record<string, unknown>>(
  url: string,
  opts: { method?: string; body?: unknown; bearer?: string } = {},
): Promise<T> {
  const method = opts.method ?? "GET";
  const target = new URL(url);
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const headers: Record<string, string> = { "user-agent": "hqchat-client/1" };
  if (payload !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(payload));
  }
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const res = await send(target, method, headers, payload).catch((e: unknown) => {
    const code = (e as { code?: string }).code;
    throw new Error(`${method} ${target.pathname}: ${code ?? (e as Error).message}`);
  });
  const text = res.text;
  const ok = res.status >= 200 && res.status < 300;
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!ok) {
    const code = typeof (body as { error?: unknown })?.error === "string" ? (body as { error: string }).error : "";
    throw new ApiError(res.status, code, `${method} ${new URL(url).pathname} → ${res.status} ${code}`.trim());
  }
  return body as T;
}
