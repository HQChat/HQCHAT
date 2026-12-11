import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import {
  API,
  TOKEN_URI,
  UPLOAD_API,
  assertion,
  nextVersionCode,
  publish,
  releaseBody,
  serviceAccount,
  versionCodeAfter,
} from "./play-upload.mjs";

const pkg = "martin.rougeron.dissqus";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
const account = JSON.stringify({
  type: "service_account",
  client_email: "uploader@hqchat.iam.gserviceaccount.com",
  private_key: pem,
  token_uri: TOKEN_URI,
});

const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString());

test("the service account is read from its JSON key", () => {
  const sa = serviceAccount(account);
  assert.equal(sa.clientEmail, "uploader@hqchat.iam.gserviceaccount.com");
  assert.equal(sa.privateKey, pem);
});

test("a key that is not a usable service account is refused", () => {
  assert.throws(() => serviceAccount(""), /PLAY_SERVICE_ACCOUNT/);
  assert.throws(() => serviceAccount("{not json"), /not JSON/);
  assert.throws(() => serviceAccount(JSON.stringify({ type: "service_account", private_key: pem })), /client_email/);
  assert.throws(() => serviceAccount(JSON.stringify({ type: "authorized_user", client_email: "a@b", private_key: pem })), /service account/);
});

test("a signed assertion is never sent anywhere but Google's token endpoint", () => {
  const elsewhere = JSON.stringify({ ...JSON.parse(account), token_uri: "https://example.com/token" });
  assert.throws(() => serviceAccount(elsewhere), /token_uri/);
});

test("nothing read from the key is repeated in an error, which CI logs", () => {
  const leaks = [
    JSON.stringify({ ...JSON.parse(account), token_uri: "https://k3y-material.example/token" }),
    JSON.stringify({ type: "k3y-material", client_email: "a@b", private_key: pem }),
  ];
  for (const key of leaks) assert.throws(() => serviceAccount(key), (err) => !err.message.includes("k3y-material"));
});

test("the assertion is an RS256 JWT for the publisher scope, valid one hour", () => {
  const jwt = assertion({ clientEmail: "uploader@x", privateKey: pem, now: 1_000 });
  const [head, claims, sig] = jwt.split(".");
  assert.deepEqual(decode(head), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(decode(claims), {
    iss: "uploader@x",
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: TOKEN_URI,
    iat: 1_000,
    exp: 4_600,
  });
  assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig, "base64url")));
});

test("the next version code is one above every bundle uploaded", () => {
  assert.equal(nextVersionCode([]), 1);
  assert.equal(nextVersionCode([{ versionCode: 3 }, { versionCode: 41 }, { versionCode: 7 }]), 42);
});

test("only the internal track is uploaded to, as a draft or completed release", () => {
  assert.deepEqual(releaseBody("internal", 42, "draft"), {
    track: "internal",
    releases: [{ versionCodes: ["42"], status: "draft" }],
  });
  assert.equal(releaseBody("internal", 42, "completed").releases[0].status, "completed");
  assert.throws(() => releaseBody("production", 42, "completed"), /track/);
  assert.throws(() => releaseBody("alpha", 42, "draft"), /track/);
  assert.throws(() => releaseBody("internal", 42, "inProgress"), /status/);
});

// A Play API that answers from a script and records every request.
function fakePlay(answers) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { method: init.method ?? "GET", url: String(url), headers: init.headers ?? {}, body: init.body };
    calls.push(call);
    const key = `${call.method} ${call.url}`;
    const answer = answers[key];
    if (!answer) return new Response(`no route ${key}`, { status: 404 });
    const { status = 200, json } = typeof answer === "function" ? answer(call) : answer;
    return new Response(status === 204 ? null : JSON.stringify(json ?? {}), { status });
  };
  return { fetch, calls };
}

const edits = `${API}/applications/${pkg}/edits`;
const uploads = `${UPLOAD_API}/applications/${pkg}/edits`;
const aab = Buffer.from("bundle bytes");
const mapping = Buffer.from("mapping bytes");
const sha256 = createHash("sha256").update(aab).digest("hex");

function happyRoutes(overrides = {}) {
  return {
    [`POST ${edits}`]: { json: { id: "e1" } },
    [`POST ${uploads}/e1/bundles?uploadType=media`]: { json: { versionCode: 42, sha256 } },
    [`POST ${uploads}/e1/deobfuscationFiles/42/proguard?uploadType=media`]: { json: {} },
    [`PUT ${edits}/e1/tracks/internal`]: { json: {} },
    [`POST ${edits}/e1:commit`]: { json: { id: "e1" } },
    [`DELETE ${edits}/e1`]: { status: 204 },
    ...overrides,
  };
}

const run = (fetch, extra = {}) =>
  publish({ fetch, token: "t0k", packageName: pkg, track: "internal", status: "draft", aab, mapping, versionCode: 42, ...extra });

test("an upload is one edit: bundle, R8 mapping, track, commit", async () => {
  const play = fakePlay(happyRoutes());
  await run(play.fetch);
  assert.deepEqual(
    play.calls.map((c) => `${c.method} ${c.url.replace(API, "").replace(UPLOAD_API, "^")}`),
    [
      `POST /applications/${pkg}/edits`,
      `POST ^/applications/${pkg}/edits/e1/bundles?uploadType=media`,
      `POST ^/applications/${pkg}/edits/e1/deobfuscationFiles/42/proguard?uploadType=media`,
      `PUT /applications/${pkg}/edits/e1/tracks/internal`,
      `POST /applications/${pkg}/edits/e1:commit`,
    ],
  );
  for (const c of play.calls) assert.equal(c.headers.Authorization, "Bearer t0k");
  assert.equal(play.calls[1].headers["Content-Type"], "application/octet-stream");
  assert.deepEqual(Buffer.from(play.calls[1].body), aab);
  assert.deepEqual(Buffer.from(play.calls[2].body), mapping);
  assert.deepEqual(JSON.parse(play.calls[3].body), releaseBody("internal", 42, "draft"));
});

test("a bundle Play stored with other bytes is not released", async () => {
  const play = fakePlay(
    happyRoutes({ [`POST ${uploads}/e1/bundles?uploadType=media`]: { json: { versionCode: 42, sha256: "00".repeat(32) } } }),
  );
  await assert.rejects(run(play.fetch), /sha256/);
  assert.equal(play.calls.at(-1).method, "DELETE");
  assert.ok(!play.calls.some((c) => c.url.endsWith(":commit")));
});

test("a bundle built with another version code is not released", async () => {
  const play = fakePlay(happyRoutes({ [`POST ${uploads}/e1/bundles?uploadType=media`]: { json: { versionCode: 41, sha256 } } }));
  await assert.rejects(run(play.fetch), /version code 41, expected 42/);
  assert.ok(!play.calls.some((c) => c.url.endsWith(":commit")));
});

test("a refused step abandons the edit and says what Play answered", async () => {
  const play = fakePlay(happyRoutes({ [`PUT ${edits}/e1/tracks/internal`]: { status: 403, json: { error: { message: "nope" } } } }));
  await assert.rejects(run(play.fetch), /403.*tracks\/internal.*nope/s);
  assert.equal(play.calls.at(-1).method, "DELETE");
  assert.ok(play.calls.at(-1).url.endsWith("/edits/e1"));
});

test("a failed abandon is reported with the error that caused it", async () => {
  const play = fakePlay(
    happyRoutes({
      [`PUT ${edits}/e1/tracks/internal`]: { status: 500, json: {} },
      [`DELETE ${edits}/e1`]: { status: 503, json: {} },
    }),
  );
  await assert.rejects(run(play.fetch), (err) => /500/.test(err.message) && /edit e1 was not abandoned.*503/s.test(err.message));
});

test("the next version code is read in an edit that is then abandoned", async () => {
  const play = fakePlay({
    [`POST ${edits}`]: { json: { id: "e2" } },
    [`GET ${edits}/e2/bundles`]: { json: { bundles: [{ versionCode: 9 }, { versionCode: 12 }] } },
    [`DELETE ${edits}/e2`]: { status: 204 },
  });
  assert.equal(await versionCodeAfter({ fetch: play.fetch, token: "t", packageName: pkg }), 13);
  assert.equal(play.calls.at(-1).method, "DELETE");
});

test("an app with no bundle yet starts at version code 1", async () => {
  const play = fakePlay({
    [`POST ${edits}`]: { json: { id: "e3" } },
    [`GET ${edits}/e3/bundles`]: { json: {} },
    [`DELETE ${edits}/e3`]: { status: 204 },
  });
  assert.equal(await versionCodeAfter({ fetch: play.fetch, token: "t", packageName: pkg }), 1);
});
