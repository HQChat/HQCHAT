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
  retitle,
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

const listings = (...pairs) => ({ json: { listings: pairs.map(([language, title]) => ({ language, title, fullDescription: "kept" })) } });
const paths = (play) => play.calls.map((c) => `${c.method} ${c.url.replace(API, "")}`);

test("the listing's title changes in every language that has another, in one committed edit", async () => {
  const play = fakePlay({
    [`POST ${edits}`]: { json: { id: "e1" } },
    [`GET ${edits}/e1/listings`]: listings(["en-US", "HQChat"], ["fr-FR", "Frncaa"], ["de-DE", "HQChat"]),
    [`PATCH ${edits}/e1/listings/en-US`]: { json: {} },
    [`PATCH ${edits}/e1/listings/de-DE`]: { json: {} },
    [`POST ${edits}/e1:commit`]: { json: { id: "e1" } },
  });
  assert.deepEqual(await retitle({ fetch: play.fetch, token: "t0k", packageName: pkg, title: "Frncaa" }), ["en-US", "de-DE"]);
  assert.deepEqual(paths(play), [
    `POST /applications/${pkg}/edits`,
    `GET /applications/${pkg}/edits/e1/listings`,
    `PATCH /applications/${pkg}/edits/e1/listings/en-US`,
    `PATCH /applications/${pkg}/edits/e1/listings/de-DE`,
    `POST /applications/${pkg}/edits/e1:commit`,
  ]);
  // A patch carries the title alone: the descriptions are not this script's to rewrite.
  assert.deepEqual(JSON.parse(play.calls[2].body), { language: "en-US", title: "Frncaa" });
});

test("a listing already under the title is left as it is, and the edit abandoned", async () => {
  const play = fakePlay({
    [`POST ${edits}`]: { json: { id: "e1" } },
    [`GET ${edits}/e1/listings`]: listings(["en-US", "Frncaa"]),
    [`DELETE ${edits}/e1`]: { status: 204 },
  });
  assert.deepEqual(await retitle({ fetch: play.fetch, token: "t0k", packageName: pkg, title: "Frncaa" }), []);
  assert.deepEqual(paths(play).slice(2), [`DELETE /applications/${pkg}/edits/e1`]);
});

test("an app with no listing yet is not given one by a rename", async () => {
  const play = fakePlay({
    [`POST ${edits}`]: { json: { id: "e1" } },
    [`GET ${edits}/e1/listings`]: { json: {} },
    [`DELETE ${edits}/e1`]: { status: 204 },
  });
  await assert.rejects(retitle({ fetch: play.fetch, token: "t0k", packageName: pkg, title: "Frncaa" }), /no store listing/);
  assert.equal(paths(play).at(-1), `DELETE /applications/${pkg}/edits/e1`);
});

test("a refused title change commits nothing", async () => {
  const play = fakePlay({
    [`POST ${edits}`]: { json: { id: "e1" } },
    [`GET ${edits}/e1/listings`]: listings(["en-US", "HQChat"]),
    [`PATCH ${edits}/e1/listings/en-US`]: { status: 403, json: { error: "forbidden" } },
    [`DELETE ${edits}/e1`]: { status: 204 },
  });
  await assert.rejects(retitle({ fetch: play.fetch, token: "t0k", packageName: pkg, title: "Frncaa" }), /Play 403/);
  assert.ok(!paths(play).some((p) => p.endsWith(":commit")));
});

test("a title Play would refuse is refused before any request", async () => {
  const play = fakePlay({});
  for (const title of ["", "   ", "a".repeat(31)]) {
    await assert.rejects(async () => retitle({ fetch: play.fetch, token: "t0k", packageName: pkg, title }), /1 to 30/);
  }
  assert.equal(play.calls.length, 0);
});
