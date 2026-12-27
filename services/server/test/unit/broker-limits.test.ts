// The broker caps how many subscriptions one client holds
// (mqtt.max_subscriptions in infra/emqx/emqx.conf), so that nothing a client
// sends grows the broker without bound.
//
// The cap has to hold everything an account at its limits subscribes to. A
// client over it is refused its next subscription and stops hearing that
// friend: no error on the server, nothing in a log, messages that never
// arrive. So whoever raises a limit, or gives a friendship one more topic,
// finds out here.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { FRIEND_CAP, GROUP_CAP } from "../../src/server/api";

const conf = fs.readFileSync(path.join(__dirname, "../../../../infra/emqx/emqx.conf"), "utf8");

/** What a client subscribes to (core/hqchat-engine: `on_connected`, `peer_filters`, `group_filters`). */
const OWN = 2; // inbox, graph
const PER_FRIEND = 5; // conversation and handshake, each shared and the friend's lane; presence
const PER_GROUP = 1; // this member's mailbox

test("an account at its friend and group limits fits under the broker's subscription cap", () => {
  const cap = Number(conf.match(/^mqtt\.max_subscriptions = (\d+)$/m)?.[1]);
  assert.ok(Number.isInteger(cap) && cap > 0, "emqx.conf states the cap");
  const most = OWN + FRIEND_CAP * PER_FRIEND + GROUP_CAP * PER_GROUP;
  assert.equal(most, 802);
  assert.ok(most <= cap, `${most} subscriptions at the limits, against a cap of ${cap}`);
});
