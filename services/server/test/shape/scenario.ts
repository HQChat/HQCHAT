/**
 * The run the shape checks read: two users on the Rust core — A over hqn/1, B
 * over the WebSocket fallback — sign up, become friends, write to each other,
 * sit idle and part, each behind its own relays so every byte either of them
 * exchanges with the stack is recorded. The marks left here are the steps
 * checks.ts and report.ts name.
 *
 * Where the stack offers the hide carrier, a third user, H, is in hide mode
 * from its first request: it sits through the same steps and, once the two
 * others have been idle, becomes A's friend and the two write to each other.
 * Its steps come last so that nothing of H reaches A in the steps A's own
 * checks read.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CoreEffect, CoreMessage } from "@hqchat/common/core";
import { CoreClient } from "@hqchat/common/core-client";
import { FLOWS, TOPIC_MARKER } from "./checks";
import { type Event, Recorder } from "./recorder";

export interface ScenarioOptions {
  /** The server's origin, such as http://localhost:28080. */
  serverUrl: string;
  /** The broker's WebSocket endpoint, such as ws://localhost:28083/mqtt. */
  wssUrl: string;
  /** The gateway's WebSocket, such as ws://127.0.0.1:28446/hqn, where the
   *  stack has no web server in front of it. Used when the server offers one. */
  sealedWsUrl?: string;
  /** The origin of the gateway's hide carrier, such as http://127.0.0.1:28447,
   *  where the stack runs one. Without it the run has no client in hide mode. */
  hideUrl?: string;
  /** How long both clients sit idle. Four keep-alives are needed to read their spacing. */
  idleMs: number;
  /** How long the scenario waits after the first connect before anything else. */
  settleMs: number;
  log?: (line: string) => void;
}

interface User {
  name: string;
  client: CoreClient;
  id: string;
  username: string;
  messages: CoreMessage[];
  effects: CoreEffect[];
}

const QUIET_MS = 1_500;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(done: () => boolean, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(50);
  }
}

function hostPort(url: string): { host: string; port: number } {
  const u = new URL(url);
  const port = Number(u.port || (u.protocol === "https:" || u.protocol === "wss:" ? 443 : 80));
  return { host: u.hostname, port };
}

interface Offered {
  /** The hqn/1 gateway the server names, or null when it offers none. */
  hqn: { host: string; port: number; ws?: string } | null;
  /** Whether it offers the hide carrier. */
  hide: boolean;
}

async function offered(serverUrl: string): Promise<Offered> {
  const res = await fetch(`${serverUrl}/auth/transport`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`/auth/transport answered ${res.status}`);
  const { hqn, hide } = (await res.json()) as { hqn: Offered["hqn"]; hide?: unknown };
  return { hqn: hqn ? { host: hqn.host, port: hqn.port, ...(hqn.ws ? { ws: hqn.ws } : {}) } : null, hide: !!hide };
}

/** A local port where nothing listens: a network that lets no raw TCP through. */
const NOWHERE = { host: "127.0.0.1", port: 1 };

/** Runs the scenario and returns its record. Throws when a step does not happen. */
export async function run(o: ScenarioOptions): Promise<readonly Event[]> {
  const say = o.log ?? (() => {});
  const { hqn, hide } = await offered(o.serverUrl);
  if (!hqn) throw new Error("the server offers no hqn/1 gateway: client A has no raw path to record");

  // B's fallback is the gateway's WebSocket when the server offers one and
  // this stack says where it listens; else the broker's own.
  const sealed = hqn.ws && o.sealedWsUrl ? o.sealedWsUrl : null;
  say(sealed ? `B falls back to the gateway's WebSocket (${hqn.ws})` : "B falls back to the broker's WebSocket");
  const hideUrl = hide && o.hideUrl ? o.hideUrl : null;
  say(hideUrl ? "H is in hide mode" : "no client in hide mode: this stack offers no hide carrier");

  const rec = new Recorder({ markers: { topic: TOPIC_MARKER } });
  const server = hostPort(o.serverUrl);
  const ports = {
    aApi: await rec.relay(FLOWS.aApi, server),
    aBroker: await rec.relay(FLOWS.aBroker, hqn),
    bApi: await rec.relay(FLOWS.bApi, server),
    bBroker: await rec.relay(FLOWS.bBroker, hostPort(sealed ?? o.wssUrl)),
    hApi: await rec.relay(FLOWS.hApi, server),
    // Where H would reach the gateway if it ever left its carrier.
    hBroker: await rec.relay(FLOWS.hBroker, hqn),
    hHide: hideUrl ? await rec.relay(FLOWS.hHide, hostPort(hideUrl)) : 0,
  };
  const dirs: string[] = [];
  const users: User[] = [];

  const user = (name: string, options: Partial<ConstructorParameters<typeof CoreClient>[0]>, api: number): User => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hqchat-shape-${name}-`));
    dirs.push(dir);
    const client = new CoreClient({
      serverUrl: `http://127.0.0.1:${api}`,
      profileId: "shape",
      dir,
      log: (line) => say(`${name}: ${line}`),
      ...options,
    });
    const u: User = { name, client, id: "", username: "", messages: [], effects: [] };
    client.onMessage((m) => u.messages.push(m));
    client.onEffect((e) => u.effects.push(e));
    users.push(u);
    return u;
  };

  // A reaches the gateway through its relay. B is on a network that lets no
  // raw TCP through, and falls back as an app would: to the gateway's
  // WebSocket when there is one, else it is kept to the broker's.
  const a = user("a", { tcpVia: { host: "127.0.0.1", port: ports.aBroker } }, ports.aApi);
  const viaRelay = (url: string) => `ws://127.0.0.1:${ports.bBroker}${new URL(url).pathname}`;
  const b = user(
    "b",
    sealed
      ? { tcpVia: NOWHERE, sealedWsUrl: viaRelay(sealed), wssUrl: `ws://${NOWHERE.host}:${NOWHERE.port}/mqtt` }
      : { hqn: false, wssUrl: viaRelay(o.wssUrl) },
    ports.bApi,
  );
  // H has every way to the broker that is a connection behind a relay of its
  // own, which must stay unused: what it exchanges goes in request bodies.
  const h = hideUrl
    ? user(
        "h",
        {
          hide: true,
          hideVia: `http://127.0.0.1:${ports.hHide}`,
          tcpVia: { host: "127.0.0.1", port: ports.hBroker },
          sealedWsUrl: `ws://127.0.0.1:${ports.hBroker}/hqn`,
          wssUrl: `ws://127.0.0.1:${ports.hBroker}/mqtt`,
        },
        ports.hApi,
      )
    : null;
  const all = h ? [a, b, h] : [a, b];

  const did = (u: User, action: string) => u.effects.some((e) => e.kind === "actionDone" && e.action === action);
  const connected = (u: User) => u.effects.some((e) => e.kind === "connection" && e.state === "connected");
  const got = (u: User, text: string) => u.messages.some((m) => m.text === text);
  const friendsWith = (u: User, other: User) => u.client.engine.friends().some((f) => f.id === other.id);
  const mark = async (label: string) => {
    await rec.settled(QUIET_MS);
    rec.mark(label);
    say(`── ${label}`);
  };
  /** `from` writes `text`; done when `to` has read it. */
  const write = async (from: User, to: User, text: string) => {
    from.client.send(to.id, text);
    await until(() => got(to, text), `${to.name} to read "${text.slice(0, 24)}"`);
  };

  try {
    await mark("signup");
    for (const u of all) {
      u.client.run(() => u.client.engine.createIdentity(Date.now()));
      u.client.start();
    }
    await until(() => all.every(connected), "every client to connect");
    for (const u of all) {
      u.username = `shape_${u.name}_${crypto.randomBytes(4).toString("hex")}`;
      u.client.run(() => u.client.engine.setUsername(u.username));
    }
    await until(() => all.every((u) => did(u, "setUsername")), "every username");
    for (const u of all) u.id = u.client.engine.myId() ?? "";
    const aOpens = a.effects.filter((e) => e.kind === "open").map((e) => e.transport);
    if (!aOpens.every((t) => t === "tcp")) throw new Error(`client A left hqn/1: it opened ${aOpens.join(", ")}`);
    await pause(o.settleMs);

    await mark("invite");
    a.client.run(() => a.client.engine.invite(b.username));
    await until(() => b.client.engine.invites().some((i) => i.id === a.id), "the invite to reach B");

    await mark("accept");
    b.client.run(() => b.client.engine.accept(a.id));
    await until(() => friendsWith(a, b) && friendsWith(b, a), "the friendship on both sides");

    await mark("text a>b");
    await write(a, b, "hello from a");

    await mark("text b>a");
    await write(b, a, "hello from b");

    await mark("long text a>b");
    await write(a, b, "long ".repeat(200));

    await mark("rotate");
    a.client.run(() => a.client.engine.rotateKeys(b.id));
    await write(a, b, "after the rotation");

    // B loses its network before the mark, so its going offline is not counted
    // against the step: what comes back to A in it is the answer to A's own
    // send. What A writes waits for B in the broker's queue.
    b.client.setReachable(false);
    await mark("absent");
    a.client.send(b.id, "while you were away");
    await pause(3_000);

    await mark("back");
    b.client.setReachable(true);
    await until(() => got(b, "while you were away"), "B to read what waited for it");

    await mark("idle");
    await pause(o.idleMs);

    if (h) {
      // A writes first in neither direction's place: H invites, so the first
      // thing H puts on its carrier for a friend is its own doing.
      await mark("hide invite");
      h.client.run(() => h.client.engine.invite(a.username));
      await until(() => a.client.engine.invites().some((i) => i.id === h.id), "H's invite to reach A");
      a.client.run(() => a.client.engine.accept(h.id));
      await until(() => friendsWith(a, h) && friendsWith(h, a), "the friendship of A and H");

      // The first message to a friend carries a handshake, which takes a
      // page of its own for its last step: it gets a step to itself.
      await mark("hide first text h>a");
      await write(h, a, "first from h");

      await mark("hide text h>a");
      await write(h, a, "hello from h");

      await mark("hide long text h>a");
      await write(h, a, "long ".repeat(200));

      await mark("hide text a>h");
      await write(a, h, "hello to h");
    }

    await mark("unfriend");
    a.client.run(() => a.client.engine.remove(b.id));
    await until(() => !friendsWith(a, b) && !friendsWith(b, a), "the friendship to end on both sides");

    await mark("delete");
    for (const u of all) u.client.run(() => u.client.engine.deleteAccount());
    await until(() => all.every((u) => u.effects.some((e) => e.kind === "accountDeleted")), "every account deleted");

    await mark("end");
    return rec.events();
  } finally {
    for (const u of users) u.client.stop();
    await rec.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
}
