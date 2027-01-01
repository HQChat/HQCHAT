/**
 * The report form (src/index.js, /report-abuse): what it asks, what it emails,
 * and what it refuses. Resend's API and the store are stand-ins, so every
 * email the Worker would send is here to be read.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, mock, test } from "node:test";

import * as site from "../src/index.js";
import { take } from "../src/limits.js";
import { memoryCounters, memoryKv } from "./counters.mjs";

const worker = site.default;

const ORIGIN = "https://frncaa.com";
const PATH = "/report-abuse";
const TO = "operator@example.test";
const KEY = "re_test_key_for_these_tests";
const ADDRESS = "198.51.100.7";
const START = Date.UTC(2026, 11, 21, 10, 0, 0);
const repo = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * An environment with the form on, and Resend replaced: `sent` holds the body
 * of every email accepted, `calls` every request made, whatever its answer.
 * `answer` is the HTTP status Resend gives, or "down" for no answer at all.
 */
function reportEnv({ answer = 200, ...bindings } = {}) {
  const sent = [];
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: new Headers(init.headers) });
    if (answer === "down") throw new TypeError("fetch failed");
    if (answer !== 200) return Response.json({ name: "validation_error", message: "refused" }, { status: answer });
    sent.push(JSON.parse(init.body));
    return Response.json({ id: "4ef2f9c0-0000-4000-8000-000000000000" });
  };
  return {
    sent,
    calls,
    ANNOUNCEMENTS: memoryKv(),
    COUNTERS: memoryCounters(site.Counters),
    REPORT_FORM_KEY: "a key only the Worker holds",
    RESEND_API_KEY: KEY,
    REPORT_TO: TO,
    ...bindings,
  };
}

const GOOD = {
  username: "@loud_account",
  category: "harassment",
  details: "They keep sending insults after being asked to stop, every evening this week.",
  email: "",
  website: "",
};

const open = (env, address = ADDRESS) =>
  worker.fetch(new Request(`${ORIGIN}${PATH}`, { headers: { "cf-connecting-ip": address } }), env);

/** The token of a freshly served form. */
async function tokenFor(env, address = ADDRESS) {
  const body = await (await open(env, address)).text();
  return body.match(/<input type="hidden" name="t" value="([^"]+)">/)[1];
}

function send(env, fields, { address = ADDRESS, headers = {} } = {}) {
  return worker.fetch(
    new Request(`${ORIGIN}${PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        "cf-connecting-ip": address,
        ...headers,
      },
      body: new URLSearchParams(fields),
    }),
    env,
  );
}

/** Opens the form, waits as a person would, and sends it. */
async function fileReport(env, fields = {}, options = {}) {
  const t = await tokenFor(env, options.address);
  mock.timers.tick(30_000);
  return send(env, { ...GOOD, ...fields, t }, options);
}

/** Runs a test with the clock held, so "four seconds later" is exact. */
const clocked = (name, fn) =>
  test(name, async () => {
    mock.timers.enable({ apis: ["Date"], now: START });
    try {
      await fn();
    } finally {
      mock.timers.reset();
    }
  });

test("without its bindings the form is off, and says where to write", async () => {
  for (const env of [
    {},
    reportEnv({ RESEND_API_KEY: undefined }),
    reportEnv({ REPORT_FORM_KEY: "" }),
    reportEnv({ COUNTERS: undefined }),
  ]) {
    const res = await open(env);
    assert.equal(res.status, 503);
    const body = await res.text();
    assert.doesNotMatch(body, /<form/);
    assert.match(body, /mailto:support@/);
  }
});

test("the form asks for a username, a reason, a description and an optional email", async () => {
  const res = await open(reportEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  // The site's no-referrer would make the form's own POST arrive with `Origin: null`.
  assert.equal(res.headers.get("referrer-policy"), "same-origin");
  const body = await res.text();
  assert.match(body, /<meta name="robots" content="noindex, follow">/);
  assert.match(body, /<form class="report" method="post" action="\/report-abuse">/);
  assert.match(body, /<input id="r-user" type="text" name="username"[^>]*required/);
  assert.match(body, /<textarea id="r-details" name="details"[^>]*required/);
  assert.match(body, /<input id="r-email" type="email" name="email"/);
  assert.doesNotMatch(body.match(/<input id="r-email"[^>]*>/)[0], /required/, "the email is optional");
  assert.match(body, /<button class="stop" type="submit">send report<\/button>/);
  // What is sent is said above the button that sends it, as in the app.
  assert.match(body, /what is sent: the username, the reason, your description/);
  // It sends people who can to the app, and says what this form cannot do.
  assert.match(body, /report\s+made in the app carries the message itself/i);
  assert.match(body, /emergency number/i);
  // No script: the form is plain HTML.
  assert.doesNotMatch(body, /<script(?! type="application\/ld\+json")/);
});

test("the reasons are the server's categories, with the labels the app shows", async () => {
  const body = await (await open(reportEnv())).text();
  const shown = [...body.matchAll(/name="category" value="([a-z]+)"[^>]*><span>([^<]+)<\/span>/g)].map((m) => [
    m[1],
    m[2],
  ]);
  const server = repo("services/server/src/server/db/reports.ts")
    .match(/REPORT_CATEGORIES = \[([^\]]+)\]/)[1]
    .match(/[a-z]+/g);
  assert.deepEqual(
    shown.map(([id]) => id).sort(),
    [...server].sort(),
    "the form and the server disagree on categories",
  );
  const app = [
    ...repo("apps/apple/HQChat/Views/Chat/ReportSheet.swift").matchAll(/Category\(id: "([a-z]+)", label: "([^"]+)"\)/g),
  ].map((m) => [m[1], m[2]]);
  assert.deepEqual(shown, app, "the form and the app's report sheet disagree");
});

test("it is not at /report, which is the apps' own API", async () => {
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/report`), reportEnv())).status, 404);
  const routed = repo("infra/terraform/cloudflare.tf").match(/worker_paths = \[([\s\S]*?)\]/)[1];
  assert.match(routed, /"\/report-abuse"/);
  assert.doesNotMatch(routed, /"\/report"/, "routing /report to the Worker would break reporting in the apps");
  assert.match(repo("infra/nixos/modules/nginx.nix"), /"= \/report"/, "the API path this test is about has moved");
});

test("the form is reachable from the support page and the footer, and stays out of the sitemap", async () => {
  const support = await (await worker.fetch(new Request(`${ORIGIN}/support`))).text();
  assert.match(support, /<a class="cap" href="\/report-abuse">report abuse<\/a>/);
  assert.match(support.slice(support.indexOf("<footer>")), /href="\/report-abuse"/);
  const sitemap = await (await worker.fetch(new Request(`${ORIGIN}/sitemap.xml`))).text();
  assert.doesNotMatch(sitemap, /report-abuse/);
  const privacy = await (await worker.fetch(new Request(`${ORIGIN}/privacy`))).text();
  assert.match(privacy, /A report you send from this website/, "the privacy policy must say what the form collects");
});

clocked("a report is emailed to the operator, once, as plain text", async () => {
  const env = reportEnv();
  const res = await fileReport(env);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<h1>Report sent<\/h1>/);
  assert.equal(env.sent.length, 1);
  const [mail] = env.sent;
  assert.deepEqual(mail.to, [TO]);
  assert.equal(mail.from, "Frncaa report form <reports@hqchat.app>");
  assert.equal(mail.subject, "Frncaa report: harassment, @loud_account");
  assert.equal(mail.html, undefined, "typed text is never sent as markup");
  assert.equal(mail.reply_to, undefined);
  assert.match(mail.text, /About: {5}@loud_account/);
  assert.match(mail.text, /Reason: {4}harassment or bullying \(harassment\)/);
  assert.match(mail.text, /Reply to: {2}no address given/);
  assert.match(mail.text, /They keep sending insults/);
  assert.match(mail.text, /cannot check who sent this/);
  assert.doesNotMatch(
    mail.text,
    new RegExp(ADDRESS.replaceAll(".", "\\.")),
    "the sender's address is not in the email",
  );
});

clocked("the email goes to Resend's API, with the key and a name for this one report", async () => {
  const env = reportEnv();
  const t = await tokenFor(env);
  mock.timers.tick(30_000);
  await send(env, { ...GOOD, t });
  assert.equal(env.calls.length, 1, "one report makes one request");
  const [call] = env.calls;
  assert.equal(call.url, "https://api.resend.com/emails");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(call.headers.get("content-type"), "application/json");
  // Resend sends one email per idempotency key; the form's token names the report.
  assert.equal(call.headers.get("idempotency-key"), `report-${t.split(".")[1]}`);
  assert.deepEqual(Object.keys(env.sent[0]).sort(), ["from", "subject", "text", "to"]);
});

clocked("reports go to the site's contact address unless the environment names another", async () => {
  const support = await (await worker.fetch(new Request(`${ORIGIN}/support`))).text();
  const contact = support.match(/href="mailto:([^"]+)"/)[1];
  const byDefault = reportEnv({ REPORT_TO: undefined });
  await fileReport(byDefault);
  assert.deepEqual(byDefault.sent[0].to, [contact]);
  const named = reportEnv({ REPORT_FROM: "abuse@mail.example.test" });
  await fileReport(named);
  assert.deepEqual(named.sent[0].to, [TO]);
  assert.equal(named.sent[0].from, "Frncaa report form <abuse@mail.example.test>");
});

clocked("an email address, when given, is where a reply goes", async () => {
  const env = reportEnv();
  await fileReport(env, { email: "someone@example.org", category: "csae" });
  const [mail] = env.sent;
  assert.equal(mail.reply_to, "someone@example.org");
  assert.match(mail.text, /Reply to: {2}someone@example\.org/);
  assert.match(mail.subject, /^URGENT Frncaa report: csae, /, "the worst category stands out in a mailbox");
});

clocked("a filled trap field gets the same page a person gets, and no email", async () => {
  const env = reportEnv();
  const res = await fileReport(env, { website: "https://spam.example" });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<h1>Report sent<\/h1>/);
  assert.equal(env.sent.length, 0);
});

clocked("a form sent the moment it was served is held back, with what was typed kept", async () => {
  const env = reportEnv();
  const t = await tokenFor(env);
  mock.timers.tick(1500);
  const res = await send(env, { ...GOOD, t });
  assert.equal(res.status, 400);
  const body = await res.text();
  assert.match(body, /that was very fast/);
  assert.match(body, /value="loud_account"/);
  assert.match(body, /They keep sending insults/);
  assert.match(body, /value="harassment" required checked/);
  assert.equal(env.sent.length, 0);
});

clocked("a form left open for hours has to be sent again", async () => {
  const env = reportEnv();
  const t = await tokenFor(env);
  mock.timers.tick(3 * 60 * 60 * 1000);
  const res = await send(env, { ...GOOD, t });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /open for a long time/);
  assert.equal(env.sent.length, 0);
});

clocked("a token that was made up, altered, or served to another address is refused", async () => {
  const env = reportEnv();
  const real = await tokenFor(env);
  const elsewhere = await tokenFor(env, "203.0.113.50");
  mock.timers.tick(30_000);
  const [stamp, mac] = real.split(".");
  for (const t of ["", "nonsense", `${stamp}.${mac.slice(0, -2)}AA`, `${Number(stamp) - 60_000}.${mac}`, elsewhere]) {
    const res = await send(env, { ...GOOD, t });
    assert.equal(res.status, 400, `token ${JSON.stringify(t)} was accepted`);
  }
  assert.equal(env.sent.length, 0);
});

clocked("a form sent twice makes one email", async () => {
  const env = reportEnv();
  const t = await tokenFor(env);
  mock.timers.tick(30_000);
  assert.equal((await send(env, { ...GOOD, t })).status, 200);
  const again = await send(env, { ...GOOD, t });
  assert.equal(again.status, 200);
  assert.match(await again.text(), /<h1>Report sent<\/h1>/);
  assert.equal(env.sent.length, 1);
});

clocked("another site cannot post the form", async () => {
  const env = reportEnv();
  const t = await tokenFor(env);
  mock.timers.tick(30_000);
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "https://elsewhere.example" }]) {
    assert.equal((await send(env, { ...GOOD, t }, { headers })).status, 403);
  }
  assert.equal(env.sent.length, 0);
});

clocked("what is typed is checked, and said back without becoming markup", async () => {
  const env = reportEnv();
  const cases = [
    [{ username: "no" }, /3 to 32 letters/],
    [{ username: "has space" }, /3 to 32 letters/],
    [{ category: "boring" }, /choose what happened/],
    [{ details: "too short" }, /at least 20 characters/],
    [{ details: "x".repeat(2001) }, /the most is 2000/],
    [{ email: "not an address" }, /does not look right/],
    // A line break in a header field is how one email becomes two.
    [{ email: "a@example.org\nBcc: victim@example.org" }, /does not look right/],
  ];
  for (const [fields, said] of cases) {
    const res = await fileReport(env, fields);
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(await res.text(), said);
  }
  const res = await fileReport(env, { details: '<script>alert("x")</script> and nothing else here' });
  assert.equal(res.status, 200, "markup in a description is text, and a report can contain it");
  assert.match(env.sent.at(-1).text, /<script>alert\("x"\)<\/script>/);
  const echoed = await (
    await fileReport(env, { username: "x", details: "</textarea><script>alert(1)</script>" })
  ).text();
  assert.doesNotMatch(echoed, /<script>alert\(1\)/);
  assert.match(echoed, /&lt;\/textarea&gt;&lt;script&gt;/);
  assert.equal(env.sent.length, 1);
});

clocked("an address sends three reports an hour; the next waits, and others are not held up", async () => {
  const env = reportEnv();
  for (let i = 0; i < 3; i++) assert.equal((await fileReport(env)).status, 200);
  const fourth = await fileReport(env);
  assert.equal(fourth.status, 429);
  assert.match(await fourth.text(), /several reports in the last hour/);
  assert.equal(env.sent.length, 3);
  assert.equal((await fileReport(env, {}, { address: "203.0.113.50" })).status, 200);
  assert.equal(env.sent.length, 4);
  // The address is counted under a keyed hash, never kept as it is.
  const keys = [...env.COUNTERS.stores.get("report").keys()];
  assert.equal(keys.filter((key) => key.startsWith("from:")).length, 2, "one count per address");
  for (const key of keys) assert.ok(!key.includes(ADDRESS), `${key} holds a network address`);
});

/** Opens the form `count` times, a moment apart so each is its own form, and gives the tokens. */
async function formsFor(env, count, address = (_) => ADDRESS) {
  const forms = [];
  for (let i = 0; i < count; i++) {
    forms.push({ address: address(i), t: await tokenFor(env, address(i)) });
    mock.timers.tick(1);
  }
  mock.timers.tick(30_000);
  return forms;
}

clocked("one form sent many times together makes one email, and every copy gets the same page", async () => {
  const env = reportEnv();
  const [{ t }] = await formsFor(env, 1);
  const answers = await Promise.all(Array.from({ length: 20 }, () => send(env, { ...GOOD, t })));
  for (const res of answers) assert.equal(res.status, 200);
  assert.equal(env.sent.length, 1);
});

clocked("reports sent together from one address are counted one by one: three go out", async () => {
  const env = reportEnv();
  const forms = await formsFor(env, 20);
  const answers = await Promise.all(forms.map(({ t }) => send(env, { ...GOOD, t })));
  const statuses = answers.map((res) => res.status);
  assert.equal(statuses.filter((status) => status === 200).length, 3);
  assert.equal(statuses.filter((status) => status === 429).length, 17);
  assert.equal(env.sent.length, 3);
});

clocked(
  "reports sent together from many addresses stop at the day's limit, and the log says it was reached",
  async () => {
    const warnings = mock.method(console, "warn", () => {});
    try {
      const env = reportEnv();
      const forms = await formsFor(env, 60, (i) => `203.0.113.${i + 1}`);
      const answers = await Promise.all(forms.map(({ t, address }) => send(env, { ...GOOD, t }, { address })));
      const statuses = answers.map((res) => res.status);
      assert.equal(statuses.filter((status) => status === 200).length, 40);
      assert.equal(statuses.filter((status) => status === 429).length, 20);
      assert.equal(env.sent.length, 40);
      // Once for the report that reached the limit, once for each one turned away.
      assert.equal(warnings.mock.callCount(), 21);
      for (const call of warnings.mock.calls) assert.deepEqual(call.arguments, ["report form: daily limit reached"]);
      // A report turned away for the day is not held against its address.
      const counted = [...env.COUNTERS.stores.get("report").keys()].filter((key) => key.startsWith("from:"));
      assert.equal(counted.length, 40);
    } finally {
      warnings.mock.restore();
    }
  },
);

clocked("when the reports cannot be counted, none is sent and the page gives the address", async () => {
  const errors = mock.method(console, "error", () => {});
  try {
    const env = reportEnv();
    const [{ t }] = await formsFor(env, 1);
    env.COUNTERS = {
      idFromName: (name) => name,
      get: () => ({
        fetch: async () => {
          throw new TypeError("the object is not reachable");
        },
      }),
    };
    const res = await send(env, { ...GOOD, t });
    assert.equal(res.status, 503);
    const body = await res.text();
    assert.match(body, /could not be sent just now/);
    assert.match(body, /mailto:support@/);
    assert.equal(env.calls.length, 0);
    assert.deepEqual(
      errors.mock.calls.map((call) => call.arguments[0]),
      ["counters unavailable"],
    );
  } finally {
    errors.mock.restore();
  }
});

clocked("the form stops for the day at its limit, and says where to write instead", async () => {
  const warnings = mock.method(console, "warn", () => {});
  const env = reportEnv();
  const day = [{ key: "day:2026-12-21", limit: 40, ttlS: 2 * 24 * 60 * 60 }];
  for (let i = 0; i < 40; i++) assert.equal((await take(env, "report", day)).ok, true);
  const res = await fileReport(env);
  warnings.mock.restore();
  assert.equal(warnings.mock.callCount(), 1, "the log says the limit turned a report away");
  assert.equal(res.status, 429);
  const body = await res.text();
  assert.match(body, /all the reports it can today/);
  assert.match(body, /mailto:support@/);
  assert.equal(env.sent.length, 0);
});

clocked("when the email cannot be sent, the page says so and gives the address", async () => {
  for (const answer of [403, 429, 500, "down"]) {
    const env = reportEnv({ answer });
    const res = await fileReport(env);
    assert.equal(res.status, 502, `Resend answering ${answer}`);
    const body = await res.text();
    assert.match(body, /could not be sent just now/);
    assert.match(body, /mailto:support@/);
    assert.doesNotMatch(body, /<h1>Report sent<\/h1>/);
    assert.doesNotMatch(body, new RegExp(KEY), "the key never reaches a page");
  }
});
