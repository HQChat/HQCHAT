// Which service a wake goes through. The push bridge decides WHO is woken
// (push-bridge.test.ts); this decides HOW: one lookup of the registered device,
// then APNs for an Apple device and FCM for an Android one.
//
// A wrong route fails silently, like every other push bug: an Android token
// handed to APNs is a 400 from Apple about a phone that never buzzes.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SendOutcome } from "../../src/server/apns";
import type { PushPlatform } from "../../src/server/db/api";
import type { FcmOutcome } from "../../src/server/fcm";
import { createWakeSender, type WakeDeps } from "../../src/server/push-send";

type Device = { platform: PushPlatform; environment: "production" | "sandbox"; token: string };

function spy(device: Device | null | Error) {
  const calls = { lookups: [] as string[], apns: [] as Device[], fcm: [] as string[] };
  const deps: WakeDeps = {
    getPushToken: async (id) => {
      calls.lookups.push(id);
      if (device instanceof Error) throw device;
      return device;
    },
    apns: async (info): Promise<SendOutcome> => {
      calls.apns.push(info as Device);
      return "sent";
    },
    fcm: async (token): Promise<FcmOutcome> => {
      calls.fcm.push(token);
      return "sent";
    },
  };
  return { deps, calls };
}

const FCM_TOKEN = `fXk3_Q-9aZ:APA91bH${"Zq8-Tm_Lw".repeat(16)}`;

test("a peer with no registered device is an ordinary no-token, and nothing is sent", async () => {
  const { deps, calls } = spy(null);
  assert.equal(await createWakeSender(deps)("u1", "t", "b"), "no-token");
  assert.deepEqual(calls.lookups, ["u1"]);
  assert.equal(calls.apns.length + calls.fcm.length, 0);
});

test("an Android device is woken through FCM, with its token as registered", async () => {
  const { deps, calls } = spy({ platform: "android", environment: "production", token: FCM_TOKEN });
  assert.equal(await createWakeSender(deps)("u1", "t", "b"), "sent");
  assert.deepEqual(calls.fcm, [FCM_TOKEN]);
  assert.equal(calls.apns.length, 0);
});

test("an iPhone and a Mac are woken through APNs, with the device as registered", async () => {
  for (const platform of ["ios", "macos"] as const) {
    const device: Device = { platform, environment: "sandbox", token: "ab".repeat(32) };
    const { deps, calls } = spy(device);
    assert.equal(await createWakeSender(deps)("u1", "t", "b"), "sent");
    assert.deepEqual(calls.apns, [device], platform);
    assert.equal(calls.fcm.length, 0, platform);
  }
});

test("the device is looked up once per wake", async () => {
  const { deps, calls } = spy({ platform: "android", environment: "production", token: FCM_TOKEN });
  await createWakeSender(deps)("u1", "t", "b");
  assert.equal(calls.lookups.length, 1);
});

test("the sender's outcome is passed through unchanged", async () => {
  const { deps } = spy({ platform: "android", environment: "production", token: FCM_TOKEN });
  deps.fcm = async () => "bad-fcm-account";
  assert.equal(await createWakeSender(deps)("u1", "t", "b"), "bad-fcm-account");
});

test("a database failure is an error outcome, never a throw", async () => {
  const { deps } = spy(new Error("connection terminated"));
  assert.equal(await createWakeSender(deps)("u1", "t", "b"), "error");
});
