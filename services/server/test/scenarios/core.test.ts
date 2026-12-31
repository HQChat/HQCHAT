// The Rust core against the real stack: a user on the core (the Engine the
// apps link, over hqn/1 when the server offers it) and a user on the TS
// reference client befriend each other and talk both ways; the core user is
// also welcomed by the helper bot, which runs on the core too. Three users on
// the core hold a group, two of them not friends of each other. A user in
// hide mode reaches the broker through the gateway's carrier and nothing else.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import type { CoreEffect, CoreMessage } from "@hqchat/common/core";
import { CoreClient, type CoreClientOptions } from "@hqchat/common/core-client";
import {
  BASE_URL,
  BOT_USERNAME,
  HIDE_URL,
  HQN_WS_URL,
  MQTT_URL,
  signedUp,
  stackUp,
  tag,
  WELCOME_AT_ONCE,
} from "./stack";

const dirs: string[] = [];
const clients: CoreClient[] = [];

after(() => {
  for (const c of clients) {
    c.run(() => c.engine.deleteAccount());
    c.stop();
  }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

interface CoreUser {
  client: CoreClient;
  id: string;
  username: string;
  /** What friends wrote to it. */
  messages: CoreMessage[];
  /** What members wrote to its groups. */
  groupMessages: CoreMessage[];
  effects: CoreEffect[];
}

/** A user on the core, signed in and connected, with the effects and messages it saw. */
async function coreUser(network: Partial<CoreClientOptions> = {}): Promise<CoreUser> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-core-scenario-"));
  dirs.push(dir);
  const client = new CoreClient({ serverUrl: BASE_URL, wssUrl: MQTT_URL, profileId: "scenario", dir, ...network });
  clients.push(client);
  const messages: CoreMessage[] = [];
  const groupMessages: CoreMessage[] = [];
  const effects: CoreEffect[] = [];
  client.onMessage((m) => messages.push(m));
  client.onGroupMessage((m) => groupMessages.push(m));
  client.onEffect((e) => effects.push(e));
  client.run(() => client.engine.createIdentity(Date.now()));
  client.start();
  await until(() => effects.some((e) => e.kind === "connection" && e.state === "connected"), "connected");
  // A username comes before the first invite.
  const username = `co_${tag()}`;
  client.run(() => client.engine.setUsername(username));
  await until(() => effects.some((e) => e.kind === "actionDone" && e.action === "setUsername"), "a username");
  const id = client.engine.myId();
  assert.ok(id, "a signed-in user has an id");
  return { client, id, username, messages, groupMessages, effects };
}

async function until(done: () => boolean, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("a core user and a TS user befriend each other and talk both ways", async (t) => {
  if (!(await stackUp(t))) return;
  const core = await coreUser();
  const { client: ts, username } = await signedUp("ts");
  core.client.run(() => core.client.engine.invite(username));
  let accepted = false;
  for (let i = 0; i < 50 && !accepted; i++) {
    const [mine] = await ts.api.invites();
    if (mine) {
      await ts.api.accept(mine.id);
      accepted = true;
    } else await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(accepted, "the TS user sees the core user's invite");
  await ts.sync();
  await ts.connect();
  await until(() => core.client.engine.friends().some((f) => f.id === ts.id), "the friendship on the core side");

  // The bot greets the TS user too, so its messages are told apart by sender.
  const coreId = (await ts.api.friends()).find((f) => f.username !== BOT_USERNAME)!.id;
  const text = `from the core ${tag()}`;
  core.client.send(ts.id, text);
  assert.equal((await ts.next(coreId, 30_000)).text, text);
  await ts.send(coreId, "from typescript");
  await until(() => core.messages.some((m) => m.text === "from typescript"), "the TS reply on the core side");
});

/** `from` invites `to` and `to` accepts: friends on both sides. */
async function befriend(from: CoreUser, to: CoreUser): Promise<void> {
  from.client.run(() => from.client.engine.invite(to.username));
  await until(() => to.client.engine.invites().some((i) => i.id === from.id), "the invite");
  to.client.run(() => to.client.engine.accept(from.id));
  await until(
    () =>
      from.client.engine.friends().some((f) => f.id === to.id) &&
      to.client.engine.friends().some((f) => f.id === from.id),
    "the friendship on both sides",
  );
}

test("a core user whose network lets no raw TCP through talks over the gateway's WebSocket", async (t) => {
  if (!(await stackUp(t))) return;
  const offered = (await (await fetch(`${BASE_URL}/auth/transport`)).json()) as { hqn: { ws?: string } | null };
  if (!offered.hqn?.ws || !HQN_WS_URL) {
    t.skip("this stack offers no gateway WebSocket");
    return;
  }
  // Raw TCP is refused, and the broker's own WebSocket leads nowhere: the
  // only way through is the sealed one.
  const nowhere = { host: "127.0.0.1", port: 1 };
  const blocked = await coreUser({ tcpVia: nowhere, sealedWsUrl: HQN_WS_URL, wssUrl: "ws://127.0.0.1:1/mqtt" });
  const other = await coreUser();
  const opened = blocked.effects.filter((e) => e.kind === "open");
  assert.deepEqual(
    opened.map((e) => (e.transport === "tcp" ? "tcp" : new URL(e.url!).pathname)),
    ["tcp", offered.hqn.ws],
    "raw TCP once, then the gateway's WebSocket",
  );

  await befriend(blocked, other);
  const text = `through the websocket ${tag()}`;
  blocked.client.send(other.id, text);
  await until(() => other.messages.some((m) => m.text === text), "the message from the blocked network");
  other.client.send(blocked.id, `and back ${text}`);
  await until(() => blocked.messages.some((m) => m.text === `and back ${text}`), "the reply on the blocked network");
});

test("a core user in hide mode talks through request bodies only, with one in speed mode and one in hide mode", async (t) => {
  if (!(await stackUp(t))) return;
  const offered = (await (await fetch(`${BASE_URL}/auth/transport`)).json()) as { hide?: { path: string } };
  if (!offered.hide || !HIDE_URL) {
    t.skip("this stack offers no hide carrier");
    return;
  }
  // Every way to the broker that is a connection leads nowhere: what gets
  // through went in a request body.
  const nowhere = {
    tcpVia: { host: "127.0.0.1", port: 1 },
    sealedWsUrl: "ws://127.0.0.1:1/hqn",
    wssUrl: "ws://127.0.0.1:1/mqtt",
  };
  const hidden = await coreUser({ hide: true, hideVia: HIDE_URL, ...nowhere });
  const alsoHidden = await coreUser({ hide: true, hideVia: HIDE_URL, ...nowhere });
  const plain = await coreUser();
  // These are people talking, each in the app: a hide link scrolls for
  // someone who is there, and what waits for them comes with the scrolls. An
  // app left open and untouched only fetches, and a first message, which
  // carries keys, would take minutes to come down.
  const there = () => {
    for (const user of [hidden, alsoHidden]) user.client.run(() => user.client.engine.setPresence(true, Date.now()));
  };

  there();
  await befriend(hidden, plain);
  there();
  await befriend(hidden, alsoHidden);
  for (const [from, to] of [
    [hidden, plain],
    [plain, hidden],
    [hidden, alsoHidden],
    [alsoHidden, hidden],
  ] as const) {
    const text = `hide ${tag()}`;
    there();
    from.client.send(to.id, text);
    // A handshake between two hide links is three crossings, each a pause
    // away at most.
    await until(() => to.messages.some((m) => m.text === text), `"${text}" on the other side`, 90_000);
  }

  for (const user of [hidden, alsoHidden]) {
    assert.equal(user.effects.filter((e) => e.kind === "open").length, 0, "no connection was ever asked for");
    const carried = user.effects.filter((e) => e.kind === "carry");
    assert.ok(carried.length > 1, "an opening, then session requests");
    assert.ok(
      carried.every((e) => e.path === offered.hide?.path),
      "all to the one path the server names",
    );
  }
  assert.ok(
    plain.effects.every((e) => e.kind !== "carry"),
    "a user in speed mode posts no body",
  );
});

test("three core users hold a group, and two who are not friends read each other in it", async (t) => {
  if (!(await stackUp(t))) return;
  const [ana, ben, cy] = [await coreUser(), await coreUser(), await coreUser()];
  await befriend(ana, ben);
  await befriend(ana, cy);
  assert.ok(!ben.client.engine.friends().some((f) => f.id === cy.id), "ben and cy are not friends");

  ana.client.run(() => ana.client.engine.createGroup("trio"));
  await until(() => ana.client.engine.groups().length === 1, "the group");
  const gid = ana.client.engine.groups()[0]!.id;
  for (const guest of [ben, cy]) {
    ana.client.run(() => ana.client.engine.inviteToGroup(gid, guest.id));
    await until(() => guest.client.engine.groupInvites().some((i) => i.group === gid), "the invitation to the group");
    assert.equal(guest.client.engine.groupInvites()[0]!.from, ana.id);
    guest.client.run(() => guest.client.engine.acceptGroup(gid));
    // An acceptance moves the server's version, and an invitation that names
    // the old one is refused: the next waits until Ana has read the new list.
    await until(
      () => ana.client.engine.groups()[0]!.members.some((m) => m.id === guest.id),
      "the new member on the admin's side",
      60_000,
    );
  }
  const all = [ana, ben, cy];
  const ids = all.map((u) => u.id).sort();
  await until(
    () =>
      all.every((u) => {
        const g = u.client.engine.groups().find((x) => x.id === gid);
        return g?.admin === ana.id && g.members.length === 3;
      }),
    "the roster of three on every side",
    60_000,
  );
  for (const u of all) {
    const g = u.client.engine.groups().find((x) => x.id === gid)!;
    assert.deepEqual(g.members.map((m) => m.id).sort(), ids);
    assert.equal(g.name, "trio", "the name travels sealed, from the admin");
  }
  assert.equal(ben.client.engine.groups()[0]!.members.find((m) => m.id === cy.id)!.friend, false);

  // Ben writes: Ana is his friend, Cy is reached through the group only.
  const text = `hello trio ${tag()}`;
  const sent = ben.client.sendGroup(gid, text);
  assert.equal(sent.recipients, 2);
  for (const reader of [ana, cy]) {
    await until(() => reader.groupMessages.some((m) => m.text === text), "ben's message in the group", 60_000);
    const got = reader.groupMessages.find((m) => m.text === text)!;
    assert.equal(got.group, gid);
    assert.equal(got.peer, ben.id);
    assert.equal(got.msgId, sent.msgId, "every copy carries one message id");
    assert.ok(!reader.messages.some((m) => m.text === text), "never shown as a message from a friend");
  }
  await until(
    () => ben.effects.some((e) => e.kind === "messageReceipts" && e.msgId === sent.msgId && e.delivered === 2),
    "both members' receipts",
    60_000,
  );

  // And back, from the member who is not his friend.
  const reply = `hello ben ${tag()}`;
  cy.client.sendGroup(gid, reply);
  for (const reader of [ana, ben]) {
    await until(() => reader.groupMessages.some((m) => m.text === reply && m.peer === cy.id), "cy's reply", 60_000);
  }
  assert.ok(!ben.client.engine.friends().some((f) => f.id === cy.id), "a shared group makes no friendship");

  // Ben reports what Cy wrote and blocks them: neither needs a friendship.
  const reported = ben.groupMessages.find((m) => m.text === reply)!.msgId;
  ben.client.run(() => ben.client.engine.report(cy.id, "harassment", reported, true, "scenario", gid));
  await until(() => ben.effects.some((e) => e.kind === "actionDone" && e.action === "report"), "the server took it");
  await until(
    () => ben.client.engine.groups()[0]!.members.find((m) => m.id === cy.id)!.blocked,
    "cy blocked on ben's side",
  );
  const unseen = `still here ${tag()}`;
  cy.client.sendGroup(gid, unseen);
  await until(() => ana.groupMessages.some((m) => m.text === unseen), "ana still reads cy", 60_000);
  const after = `ana, after ${tag()}`;
  ana.client.sendGroup(gid, after);
  await until(() => ben.groupMessages.some((m) => m.text === after), "ben still reads ana", 60_000);
  assert.ok(!ben.groupMessages.some((m) => m.text === unseen), "ben is shown nothing cy writes");
});

/** The helper bot's id: the server makes it a friend of every new account. */
async function helperOf(user: CoreUser): Promise<string> {
  const helper = () => user.client.engine.friends().find((f) => f.username === BOT_USERNAME);
  await until(() => helper() !== undefined, "the bot as a friend");
  return helper()!.id;
}

test("the helper bot, on the core, welcomes a new user who is on the core", async (t) => {
  if (!(await stackUp(t))) return;
  const core = await coreUser();
  const welcomed = () => core.messages.some((m) => m.text.startsWith("welcome to frncaa"));
  // Where the bot welcomes at once, the welcome comes unasked. A deployed bot
  // holds it back for minutes, or until the account writes: there the first
  // message brings it.
  if (WELCOME_AT_ONCE) await until(welcomed, "the bot's welcome", 60_000);
  const bot = await helperOf(core);
  core.client.send(bot, "/help");
  await until(welcomed, "the bot's welcome", 60_000);
  await until(() => core.messages.filter((m) => m.peer === bot).length >= 2, "the bot's answer");
});

// Only where the bot's Anthropic API is the local stub (run-local.sh): against
// a deployment this would spend real replies.
test("after /ai on, the helper answers free text with AI, and /ai off stops it", async (t) => {
  if (process.env.TEST_BOT_AI !== "stub") {
    t.skip("TEST_BOT_AI is not stub: the bot's AI is not the local stub");
    return;
  }
  if (!(await stackUp(t))) return;
  const core = await coreUser();
  const bot = await helperOf(core);
  const from = (prefix: string) => () => core.messages.some((m) => m.peer === bot && m.text.startsWith(prefix));

  // Where the bot welcomes at once, its welcome is read first: a first
  // message that crosses it opens the session from both ends, and the one
  // that yields comes late.
  if (WELCOME_AT_ONCE) await until(from("welcome to frncaa"), "the bot's welcome", 60_000);
  core.client.send(bot, "what is frncaa?");
  await until(from("i can answer that with AI"), "the nudge before /ai on");
  core.client.send(bot, "/ai on");
  await until(from("AI replies are on"), "/ai on's answer");
  core.client.send(bot, "what is frncaa, again?");
  await until(from("stub: what is frncaa, again?"), "the AI reply");
  core.client.send(bot, "/ai off");
  await until(from("AI replies are off"), "/ai off's answer");
});
