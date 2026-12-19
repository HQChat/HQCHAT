// The FCM sender: the service-account JWT, the OAuth exchange, the request
// Google receives, and every reason an Android phone does or does not buzz.
//
// `fetch` is the only way out of the module, so a scripted `globalThis.fetch`
// stands in for both Google endpoints and records exactly what was sent: URL,
// headers and body are asserted as they would leave the process.
//
// The module is reloaded per test, as apns-send.test.ts does: the parsed
// account and the access token are module-level with no reset (one of each per
// process in production).

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { logger, setLogLevel } from "@hqchat/common/logger";

setLogLevel("debug");

// --- the account ----------------------------------------------------------------------

const RSA = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const ACCOUNT = {
  type: "service_account",
  project_id: "hqchat-test",
  private_key_id: "0123456789abcdef",
  private_key: RSA.privateKey,
  client_email: "push@hqchat-test.iam.gserviceaccount.com",
  token_uri: "https://oauth2.googleapis.com/token",
};

const FULL = { FCM_SERVICE_ACCOUNT: JSON.stringify(ACCOUNT) };

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SEND_URL = "https://fcm.googleapis.com/v1/projects/hqchat-test/messages:send";

/** An FCM registration token as Android hands it out: mixed case, colon, dash, underscore. */
const DEVICE = `fXk3_Q-9aZ:APA91bH${"Zq8-Tm_Lw".repeat(16)}`;

// --- the scripted network -----------------------------------------------------------------

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal | undefined;
}

const seen: Seen[] = [];
type Reply = { status: number; body: unknown } | "throw" | "hang";
/** Replies for the token endpoint and the send endpoint, each consumed in order. */
let tokenReplies: Reply[] = [];
let sendReplies: Reply[] = [];

const realFetch = globalThis.fetch;
let accessTokens = 0;

function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  seen.push({ url, headers, body: String(init?.body ?? ""), signal: init?.signal ?? undefined });
  const queue = url === TOKEN_URL ? tokenReplies : sendReplies;
  const r: Reply =
    queue.shift() ??
    (url === TOKEN_URL
      ? { status: 200, body: { access_token: `ya29.token-${++accessTokens}`, expires_in: 3599, token_type: "Bearer" } }
      : { status: 200, body: { name: "projects/hqchat-test/messages/1" } });
  if (r === "throw") return Promise.reject(new TypeError("fetch failed"));
  if (r === "hang") {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
    });
  }
  return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status }));
}

const tokenCalls = () => seen.filter((s) => s.url === TOKEN_URL);
const sendCalls = () => seen.filter((s) => s.url !== TOKEN_URL);

// --- loading the module under test ----------------------------------------------------

const fcmPath = require.resolve("../../src/server/fcm");
type Fcm = typeof import("../../src/server/fcm");

/** Raw arguments handed to the logger during the current `withFcm` call. */
const handed: string[] = [];

async function withFcm(
  env: Record<string, string | undefined>,
  fn: (fcm: Fcm, log: string[]) => Promise<void> | void,
): Promise<void> {
  const saved = process.env.FCM_SERVICE_ACCOUNT;
  if (env.FCM_SERVICE_ACCOUNT === undefined) delete process.env.FCM_SERVICE_ACCOUNT;
  else process.env.FCM_SERVICE_ACCOUNT = env.FCM_SERVICE_ACCOUNT;
  delete require.cache[fcmPath];

  const log: string[] = [];
  const savedConsole = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ["log", "warn", "error"] as const) {
    (console as any)[k] = (...a: unknown[]) => log.push(a.map(String).join(" "));
  }
  // What this module PASSES to the logger, before the scrubber sees it (see
  // apns-send.test.ts for why the console alone proves nothing).
  handed.length = 0;
  const savedLogger = { error: logger.error, warn: logger.warn, debug: logger.debug };
  for (const k of ["error", "warn", "debug"] as const) {
    const real = savedLogger[k];
    (logger as any)[k] = (...a: unknown[]) => {
      handed.push(a.map(String).join(" "));
      return (real as any)(...a);
    };
  }

  seen.length = 0;
  tokenReplies = [];
  sendReplies = [];
  globalThis.fetch = fakeFetch as typeof fetch;

  const fcm = require(fcmPath) as Fcm;
  try {
    await fn(fcm, log);
  } finally {
    globalThis.fetch = realFetch;
    Object.assign(logger, savedLogger);
    Object.assign(console, savedConsole);
    if (saved === undefined) delete process.env.FCM_SERVICE_ACCOUNT;
    else process.env.FCM_SERVICE_ACCOUNT = saved;
  }
}

const part = (jwt: string, i: number) => JSON.parse(Buffer.from(jwt.split(".")[i]!, "base64url").toString("utf8"));

/** The signed assertion from the last token exchange. */
const lastAssertion = () => new URLSearchParams(tokenCalls().at(-1)!.body).get("assertion")!;

// --- configuration ----------------------------------------------------------------------

test("no configuration is reported as no-fcm-config, and nothing leaves the process", async () => {
  await withFcm({}, async (fcm) => {
    assert.equal(fcm.FcmService.enabled(), false);
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "no-fcm-config");
    assert.equal(seen.length, 0);
  });
});

test("an unusable account is reported before anything is sent", async () => {
  await withFcm({ FCM_SERVICE_ACCOUNT: "{" }, async (fcm) => {
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "bad-fcm-account");
    assert.equal(seen.length, 0);
  });
});

test("gaps names what is wrong, and is empty when ready", async () => {
  await withFcm({}, (fcm) => assert.match(fcm.FcmService.gaps().join(" "), /FCM_SERVICE_ACCOUNT/));
  await withFcm(FULL, (fcm) => assert.deepEqual(fcm.FcmService.gaps(), []));
});

// --- the OAuth exchange ---------------------------------------------------------------------

test("the assertion is a real RS256 JWT for the messaging scope, signed by the account", async () => {
  await withFcm(FULL, async (fcm) => {
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "sent");
    const call = tokenCalls().at(-1)!;
    const form = new URLSearchParams(call.body);
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    assert.match(call.headers["content-type"] ?? "", /application\/x-www-form-urlencoded/);

    const jwt = lastAssertion();
    assert.deepEqual(part(jwt, 0), { alg: "RS256", typ: "JWT", kid: ACCOUNT.private_key_id });
    const claims = part(jwt, 1);
    assert.equal(claims.iss, ACCOUNT.client_email);
    assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
    assert.equal(claims.aud, TOKEN_URL);
    assert.equal(claims.exp - claims.iat, 3600);

    const [h, p, s] = jwt.split(".");
    const ok = crypto.verify(
      "RSA-SHA256",
      Buffer.from(`${h}.${p}`),
      crypto.createPublicKey(RSA.publicKey),
      Buffer.from(s!, "base64url"),
    );
    assert.ok(ok, "the signature does not verify under the account's public key");
  });
});

test("the exchange goes to Google whatever token_uri the file names", async () => {
  // The JWT is a bearer credential for the account: it is sent to one host only.
  const env = { FCM_SERVICE_ACCOUNT: JSON.stringify({ ...ACCOUNT, token_uri: "https://evil.test/token" }) };
  await withFcm(env, async (fcm) => {
    await fcm.FcmService.sendTo(DEVICE, "t", "b");
    assert.ok(
      seen.every((s) => s.url === TOKEN_URL || s.url === SEND_URL),
      seen.map((s) => s.url).join(", "),
    );
  });
});

test("the access token is reused within its lifetime and refreshed before it ends", async () => {
  // Minting one per push is a second round trip per wake and what Google rate-limits.
  await withFcm(FULL, async (fcm) => {
    const realNow = Date.now;
    try {
      let clock = 1_700_000_000_000;
      Date.now = () => clock;
      await fcm.FcmService.sendTo(DEVICE, "t", "b");
      clock += 3000 * 1000;
      await fcm.FcmService.sendTo(DEVICE, "t", "b");
      assert.equal(tokenCalls().length, 1, "a fresh token was minted inside its lifetime");
      assert.equal(sendCalls()[1]!.headers.authorization, `Bearer ya29.token-${accessTokens}`);

      clock += 400 * 1000; // 3400 s: within five minutes of the 3599 s expiry
      await fcm.FcmService.sendTo(DEVICE, "t", "b");
      assert.equal(tokenCalls().length, 2, "the token was not refreshed near its end");
      assert.equal(part(lastAssertion(), 1).iat, Math.floor(clock / 1000));
    } finally {
      Date.now = realNow;
    }
  });
});

test("a refused exchange is a bad account, and is tried again on the next wake", async () => {
  await withFcm(FULL, async (fcm) => {
    tokenReplies = [{ status: 400, body: { error: "invalid_grant", error_description: "Invalid JWT Signature." } }];
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "bad-fcm-account");
    assert.equal(sendCalls().length, 0);
    assert.match(handed.join("\n"), /invalid_grant/);
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "sent");
  });
});

test("an exchange that cannot reach Google is a rejection, not a throw", async () => {
  await withFcm(FULL, async (fcm) => {
    tokenReplies = ["throw"];
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "rejected");
  });
});

// --- the push ---------------------------------------------------------------------------

test("the push is addressed to the device, high priority, and collapses", async () => {
  await withFcm(FULL, async (fcm) => {
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "New message", "You have a new message"), "sent");
    const call = sendCalls().at(-1)!;
    assert.equal(call.url, SEND_URL);
    assert.equal(call.headers.authorization, `Bearer ya29.token-${accessTokens}`);
    assert.match(call.headers["content-type"] ?? "", /application\/json/);
    const { message } = JSON.parse(call.body);
    assert.equal(message.token, DEVICE, "the registration token was altered");
    assert.deepEqual(message.notification, { title: "New message", body: "You have a new message" });
    assert.equal(message.android.priority, "HIGH");
    assert.equal(message.android.collapse_key, "new-message");
    assert.equal(message.android.notification.tag, "new-message");
    assert.equal(message.data, undefined, "a wake carries nothing but the notification");
  });
});

test("the message text is carried verbatim, however it is written", async () => {
  await withFcm(FULL, async (fcm) => {
    const body = `quotes " and \\ and émoji 🔐 and\nnewline`;
    await fcm.FcmService.sendTo(DEVICE, "t", body);
    assert.equal(JSON.parse(sendCalls().at(-1)!.body).message.notification.body, body);
  });
});

test("an unregistered device is a rejection, logged by Google's reason", async () => {
  await withFcm(FULL, async (fcm) => {
    sendReplies = [
      { status: 404, body: { error: { code: 404, status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } } },
    ];
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "rejected");
    assert.match(handed.join("\n"), /UNREGISTERED/);
  });
});

test("a 401 on send drops the access token, so the next wake mints a new one", async () => {
  await withFcm(FULL, async (fcm) => {
    sendReplies = [{ status: 401, body: { error: { code: 401, status: "UNAUTHENTICATED" } } }];
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "rejected");
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "sent");
    assert.equal(tokenCalls().length, 2);
  });
});

test("a rejection is not retried", async () => {
  await withFcm(FULL, async (fcm) => {
    sendReplies = [{ status: 500, body: { error: { code: 500, status: "INTERNAL" } } }];
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "rejected");
    assert.equal(sendCalls().length, 1);
  });
});

test("a send that cannot reach Google is a rejection, not a throw", async () => {
  await withFcm(FULL, async (fcm) => {
    sendReplies = ["throw"];
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "rejected");
  });
});

test("a request Google never answers is given up on", async () => {
  await withFcm(FULL, async (fcm) => {
    sendReplies = ["hang"];
    const started = Date.now();
    assert.equal(await fcm.FcmService.sendTo(DEVICE, "t", "b"), "rejected");
    assert.ok(Date.now() - started < 15_000);
    assert.ok(sendCalls().at(-1)!.signal, "the request had no deadline");
  });
});

// --- what a failure is allowed to say ---------------------------------------------------

test("a rejection logs Google's reason and not the registration token", async () => {
  await withFcm(FULL, async (fcm, log) => {
    sendReplies = [
      {
        status: 400,
        body: { error: { code: 400, status: "INVALID_ARGUMENT", message: `bad token ${DEVICE}` } },
      },
    ];
    await fcm.FcmService.sendTo(DEVICE, "t", "b");
    assert.match(handed.join("\n"), /INVALID_ARGUMENT/);
    assert.ok(!handed.join("\n").includes(DEVICE), `the token was handed to the logger:\n${handed.join("\n")}`);
    assert.ok(!log.join("\n").includes(DEVICE));
  });
});

test("neither the title, the body, the access token nor the key is logged", async () => {
  await withFcm(FULL, async (fcm, log) => {
    tokenReplies = [{ status: 200, body: { access_token: "ya29.secret-access", expires_in: 3599 } }];
    sendReplies = [{ status: 500, body: { error: { code: 500, status: "INTERNAL" } } }];
    await fcm.FcmService.sendTo(DEVICE, "Ada Lovelace", "meet me at midnight");
    const all = `${handed.join("\n")}\n${log.join("\n")}`;
    for (const secret of ["midnight", "Ada Lovelace", "ya29.secret-access", RSA.privateKey.split("\n")[1]!]) {
      assert.ok(!all.includes(secret), `${secret.slice(0, 12)}… was logged:\n${all}`);
    }
  });
});
