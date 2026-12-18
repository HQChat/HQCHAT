// A friend whose chat with the bot stopped delivering resets the secure
// session; the core asks the bot once the friend proved its key, and the bot
// accepts.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { CoreEffect } from "@hqchat/common/core";
import type { CoreClient } from "@hqchat/common/core-client";
import { Bot, Greeted } from "../../src/bot";

test("a friend's proven reset is accepted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-reset-"));
  try {
    let emit: (e: CoreEffect) => void = () => {};
    const accepted: string[] = [];
    const client = {
      onMessage: () => {},
      onEffect: (fn: (e: CoreEffect) => void) => {
        emit = fn;
      },
      run: (command: () => CoreEffect[]) => command(),
      engine: {
        acceptReset: (peer: string) => {
          accepted.push(peer);
          return [];
        },
      },
    };
    new Bot(client as unknown as CoreClient, new Greeted(path.join(dir, "greeted.json")), "helper", 60_000);
    emit({ kind: "resetRequested", peer: "friend" } as CoreEffect);
    assert.deepEqual(accepted, ["friend"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
