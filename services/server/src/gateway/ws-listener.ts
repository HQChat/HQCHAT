import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import { createWebSocketStream, WebSocketServer } from "ws";

/**
 * hqn/1 inside a WebSocket: the gateway's second way in, for a client whose
 * network lets no raw TCP through. The client reaches it through the web
 * server (TLS, then a proxied upgrade), so whoever ends that TLS sees the
 * same sealed frames a raw-TCP observer does, never topics or the CONNECT.
 *
 * The WebSocket is only a carrier. Its messages are read as one byte stream
 * and handed to the gateway's front door, which applies the same admission,
 * handshake and refusals as on raw TCP.
 *
 * This listener is bound to a private address: only the web server reaches
 * it. That is why the client address the web server reports (`X-Real-IP`) is
 * believed here, and why it must never listen on a public interface.
 */

export interface WebSocketListenerOptions {
  /** The one path that is upgraded. */
  path: string;
  /** The gateway's front door (`createGateway().accept`). */
  accept: (stream: Duplex, ip: string) => void;
  /** Largest WebSocket message taken. A client writes whole MQTT packets, sealed. */
  maxMessageBytes?: number;
}

/** Above the broker's largest packet (256 kB) and the frames that seal it. */
const DEFAULT_MAX_MESSAGE_BYTES = 512 * 1024;

/** The address the limits are counted under: the one reported, when it is an address. */
export function clientAddress(req: http.IncomingMessage): string {
  const reported = req.headers["x-real-ip"];
  if (typeof reported === "string" && net.isIP(reported.trim()) !== 0) return reported.trim();
  return req.socket.remoteAddress ?? "?";
}

export function createWebSocketListener(o: WebSocketListenerOptions): http.Server {
  const sockets = new WebSocketServer({
    noServer: true,
    // Sealed bytes do not compress, and inflating is work done for a stranger.
    perMessageDeflate: false,
    maxPayload: o.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
  });
  // Anything that is not an upgrade of the one path gets a closed socket and no answer.
  const server = http.createServer((req) => req.socket.destroy());
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== o.path) {
      socket.destroy();
      return;
    }
    socket.on("error", () => {
      /* a reset client is not an event worth logging */
    });
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const stream = createWebSocketStream(ws);
      stream.on("error", () => {
        /* an oversized or malformed message ends the link; the gateway sees the close */
      });
      // A WebSocket that closes only ends the stream's readable half, and the
      // gateway releases a link when its stream closes: close it with the socket.
      ws.once("close", () => stream.destroy());
      o.accept(stream, clientAddress(req));
    });
  });
  return server;
}
