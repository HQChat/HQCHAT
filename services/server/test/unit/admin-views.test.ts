// The admin dashboard renders what users typed (report notes, excerpts) into a
// page an operator acts on. Escaping is what keeps a note from becoming markup,
// and the control/bidi escapes keep it from reordering what the operator reads.

import assert from "node:assert/strict";
import type * as http from "node:http";
import { test } from "node:test";
import { hostName, sameOrigin } from "../../src/admin/app";
import { ago, Html, html, text } from "../../src/admin/views";

test("text escapes markup and quotes", () => {
  assert.equal(
    text(`<script>alert("x")</script>&'`).value,
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;",
  );
});

test("text shows control and bidirectional characters as escapes, keeping newlines and tabs", () => {
  assert.equal(text("a\u202eb\u2066c").value, "a\\u202eb\\u2066c");
  assert.equal(text("bell\u0007 esc\u001b[2J cr\r").value, "bell\\x07 esc\\x1b[2J cr\\x0d");
  assert.equal(text("line\n\tindented").value, "line\n\tindented");
});

test("html escapes interpolations unless they are Html already", () => {
  const note = `"><img src=x onerror=alert(1)>`;
  const out = html`<p title="${note}">${note}${html`<b>ok</b>`}${[html`<i>1</i>`, "<2>"]}</p>`;
  assert.ok(out instanceof Html);
  assert.equal(
    out.value,
    `<p title="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">&quot;&gt;&lt;img src=x onerror=alert(1)&gt;<b>ok</b><i>1</i>&lt;2&gt;</p>`,
  );
  assert.equal(html`${null}${undefined}${false}${0}`.value, "0");
});

test("ago reads as a person would say it", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  assert.equal(ago(new Date("2026-12-16T11:59:30Z"), now), "just now");
  assert.equal(ago(new Date("2026-12-16T11:15:00Z"), now), "45 min ago");
  assert.equal(ago(new Date("2026-12-16T09:00:00Z"), now), "3 h ago");
  assert.equal(ago(new Date("2026-12-13T12:00:00Z"), now), "3 d ago");
});

test("hostName takes the name off a Host header and refuses junk", () => {
  assert.equal(hostName("127.0.0.1:8082"), "127.0.0.1");
  assert.equal(hostName("LOCALHOST"), "localhost");
  assert.equal(hostName("[::1]:8082"), "[::1]");
  assert.equal(hostName("evil.example:8082"), "evil.example");
  assert.equal(hostName(undefined), null);
  assert.equal(hostName("a b"), null);
  assert.equal(hostName("127.0.0.1:8082/x"), null);
});

function req(headers: Record<string, string>): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage;
}

test("sameOrigin needs an Origin equal to this host and no cross-site fetch", () => {
  assert.equal(sameOrigin(req({ host: "127.0.0.1:8082", origin: "http://127.0.0.1:8082" })), true);
  assert.equal(
    sameOrigin(req({ host: "127.0.0.1:8082", origin: "http://127.0.0.1:8082", "sec-fetch-site": "same-origin" })),
    true,
  );
  assert.equal(sameOrigin(req({ host: "127.0.0.1:8082" })), false, "no Origin");
  assert.equal(sameOrigin(req({ host: "127.0.0.1:8082", origin: "null" })), false);
  assert.equal(sameOrigin(req({ host: "127.0.0.1:8082", origin: "http://127.0.0.1:9999" })), false, "another port");
  assert.equal(sameOrigin(req({ host: "127.0.0.1:8082", origin: "https://evil.example" })), false);
  assert.equal(
    sameOrigin(req({ host: "127.0.0.1:8082", origin: "http://127.0.0.1:8082", "sec-fetch-site": "cross-site" })),
    false,
  );
});
