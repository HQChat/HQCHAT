// Whether FCM can send, as a function of the environment. FCM needs one
// setting, the Firebase service-account JSON, and it fails in the same silent
// way APNs does: a server holding an unusable account boots, and every Android
// phone simply never buzzes.
//
// Pure and env-injected, like apns-config.test.ts: mutating the real
// `process.env` would leak into whichever file ran next.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { test } from "node:test";
import { fcmGaps, fcmIntended, fcmSummary, parseServiceAccount } from "../../src/server/fcm-config";

/** A genuine RSA key in the PKCS#8 container Google's service-account JSON carries. */
const RSA = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/** Right container, wrong algorithm: RS256 cannot be signed with it. */
const EC_PEM = crypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

/** The file Firebase hands out, in the shape it is downloaded. */
const ACCOUNT = {
  type: "service_account",
  project_id: "hqchat-test",
  private_key_id: "0123456789abcdef",
  private_key: RSA.privateKey,
  client_email: "push@hqchat-test.iam.gserviceaccount.com",
  client_id: "1234567890",
  token_uri: "https://oauth2.googleapis.com/token",
};

const FULL = { FCM_SERVICE_ACCOUNT: JSON.stringify(ACCOUNT) };

// --- the service account, whatever shape it arrived in ------------------------------

test("a downloaded service-account file parses to what the sender needs", () => {
  const r = parseServiceAccount(FULL.FCM_SERVICE_ACCOUNT);
  assert.ok(r.ok, r.ok ? "" : r.problem);
  assert.equal(r.account.projectId, "hqchat-test");
  assert.equal(r.account.clientEmail, ACCOUNT.client_email);
  assert.equal(crypto.createPrivateKey(r.account.privateKey).asymmetricKeyType, "rsa");
});

test("the JSON pretty-printed over several lines parses too", () => {
  const r = parseServiceAccount(JSON.stringify(ACCOUNT, null, 2));
  assert.ok(r.ok, r.ok ? "" : r.problem);
});

test("a key whose newlines were flattened to literal \\n still loads", () => {
  // How a secret pasted through a single-line env field arrives.
  const flattened = JSON.stringify({ ...ACCOUNT, private_key: RSA.privateKey.replace(/\n/g, "\\n") });
  const r = parseServiceAccount(flattened);
  assert.ok(r.ok, r.ok ? "" : r.problem);
  assert.equal(crypto.createPrivateKey(r.account.privateKey).asymmetricKeyType, "rsa");
});

test("each missing field is named, not guessed at", () => {
  for (const field of ["project_id", "client_email", "private_key"] as const) {
    const { [field]: _gone, ...rest } = ACCOUNT;
    const r = parseServiceAccount(JSON.stringify(rest));
    assert.equal(r.ok, false, field);
    assert.match(r.ok ? "" : r.problem, new RegExp(field), field);
  }
});

test("something other than a service account is refused for what it is", () => {
  // An OAuth client secret or a google-services.json is the common mix-up.
  const r = parseServiceAccount(JSON.stringify({ ...ACCOUNT, type: "authorized_user" }));
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.problem, /service_account/);
});

test("text that is not JSON is refused", () => {
  for (const raw of ["", "   ", "{", "hqchat-test", "[]", "null", "42"]) {
    const r = parseServiceAccount(raw);
    assert.equal(r.ok, false, JSON.stringify(raw));
  }
  assert.equal(parseServiceAccount(undefined).ok, false);
});

test("an EC key in the right container is refused: RS256 needs RSA", () => {
  const r = parseServiceAccount(JSON.stringify({ ...ACCOUNT, private_key: EC_PEM }));
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.problem, /RSA/);
});

test("a corrupt key is refused without echoing it", () => {
  const corrupt = RSA.privateKey.replace(/[A-Za-z]{20}/, "AAAAAAAAAAAAAAAAAAAA");
  const r = parseServiceAccount(JSON.stringify({ ...ACCOUNT, private_key: corrupt }));
  assert.equal(r.ok, false);
  const secret = RSA.privateKey.split("\n")[2]!;
  assert.ok(!(r.ok ? "" : r.problem).includes(secret.slice(0, 16)), "key material in the problem");
});

test("no problem ever carries key material", () => {
  const secret = RSA.privateKey.split("\n")[1]!;
  const variants = [
    { ...ACCOUNT, type: "nope" },
    { ...ACCOUNT, project_id: "" },
    { ...ACCOUNT, private_key: RSA.privateKey.slice(0, 200) },
  ];
  for (const v of variants) {
    const r = parseServiceAccount(JSON.stringify(v));
    assert.equal(r.ok, false);
    assert.ok(!(r.ok ? "" : r.problem).includes(secret.slice(0, 16)), r.ok ? "" : r.problem);
  }
});

// --- gaps, intent and the one-line summary ------------------------------------------

test("a complete configuration has no gaps", () => {
  assert.deepEqual(fcmGaps(FULL), []);
  assert.equal(fcmIntended(FULL), true);
});

test("nothing set is a gap, and NOT intended", () => {
  assert.equal(fcmIntended({}), false);
  assert.match(fcmGaps({}).join(" "), /FCM_SERVICE_ACCOUNT/);
});

test("whitespace is not configuration", () => {
  assert.equal(fcmIntended({ FCM_SERVICE_ACCOUNT: "  \n" }), false);
});

test("an unusable account is intended, and its gap says why", () => {
  const env = { FCM_SERVICE_ACCOUNT: JSON.stringify({ ...ACCOUNT, private_key: EC_PEM }) };
  assert.equal(fcmIntended(env), true);
  assert.match(fcmGaps(env).join(" "), /RSA/);
});

test("the summary states the outcome, not the inputs", () => {
  assert.match(fcmSummary(FULL), /FCM ready/);
  assert.match(fcmSummary(FULL), /hqchat-test/);
  assert.ok(!fcmSummary(FULL).includes(ACCOUNT.client_email), "the summary names the account");
  assert.match(fcmSummary({}), /not configured/);
  assert.match(fcmSummary({}), /Android/);
  assert.match(fcmSummary({ FCM_SERVICE_ACCOUNT: "{" }), /INCOMPLETE/);
});

// --- at boot: a warning, never a refusal ----------------------------------------------
//
// As for APNs (apns-config.test.ts), these spawn a real process because the
// regression would be the exit itself.

const BOOT = path.join(__dirname, "..", "helpers", "assert-config-boot.ts");

function boot(env: Record<string, string>, needs: string[]): { code: number; out: string } {
  const r = spawnSync(process.execPath, ["--import", "tsx", BOOT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      DATABASE_URL: "postgres://x@localhost/x",
      ENV_FILE: "/nonexistent/.env",
      __NEEDS__: JSON.stringify(needs),
      ...env,
    },
  });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

test("an unusable FCM account warns; it does not stop the service", () => {
  const r = boot({ FCM_SERVICE_ACCOUNT: "{" }, ["fcm"]);
  assert.equal(r.code, 0, `refused to start:\n${r.out}`);
  assert.match(r.out, /FCM is partially configured/);
  assert.doesNotMatch(r.out, /refusing to start/);
});

test("no FCM at all still starts, and still says so", () => {
  const r = boot({}, ["fcm"]);
  assert.equal(r.code, 0, `refused to start:\n${r.out}`);
  assert.match(r.out, /FCM is not configured/);
});

test("a service that does not send never mentions FCM", () => {
  const r = boot({ FCM_SERVICE_ACCOUNT: "{" }, []);
  assert.equal(r.code, 0, `refused to start:\n${r.out}`);
  assert.doesNotMatch(r.out, /FCM/);
});

test("a complete configuration is silent about FCM", () => {
  const r = boot(FULL, ["fcm"]);
  assert.equal(r.code, 0, `refused to start:\n${r.out}`);
  assert.doesNotMatch(r.out, /FCM/);
});
