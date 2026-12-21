/**
 * hqchat — the marketing site, served at the root of hqchat.app.
 *
 * The site and the API are the same host, which is what keeps the donate form
 * a same-origin POST: the Worker takes the exact paths below and everything
 * else falls through to nginx. `serverHost` in
 * apps/apple/HQChat/Deployment.swift names this host too.
 *
 * It moved here from a subdomain of a personal domain, and that move was a
 * BREAKING one — builds already installed carry the old host and cannot be
 * told otherwise. See `CANONICAL_HOST` below for what this Worker does with a
 * request that arrives on any other name.
 *
 * One Cloudflare Worker, no build step, no executable JavaScript, no external
 * assets. Styles are inlined because the CSP is `default-src 'none'`, and
 * widening it for a webfont would be a poor trade on a page whose entire
 * argument is "we took the careful option". The only <script> elements are
 * `type="application/ld+json"` DATA BLOCKS: the HTML parser hands them to
 * nobody, they are never executed, and CSP does not gate them. They exist
 * because structured data is the only machine-readable way to tell a search
 * engine that the thing being described is a free app with a store listing and
 * a public repository. The three images the site has (the icon, the touch
 * icon, the social card) are served by this Worker from its own source, which
 * is why `img-src` admits 'self' and nothing else.
 *
 * Both halves of the product are public — the app and the server, in one
 * repository — and a good deal of the copy below
 * turns on that. Their URLs and the asymmetry in their licensing live in one
 * place; see CLIENT_REPO / SERVER_REPO.
 *
 * Routes (each an EXACT Terraform route — see infra/terraform/cloudflare.tf):
 *   /             the site: what hqChat is, what the app does, the promises
 *   /security     how a message is protected, what the server sees, the limits
 *   /open-source  the repository, the licences, building and self-hosting
 *   /compare      hqChat beside the messengers people already use
 *   /faq          questions and answers, with FAQPage structured data
 *   /crypto       the long-form protocol write-up
 *   /donate       what it costs, and the ask
 *   /privacy      privacy policy   (App Store requires a public privacy URL)
 *   /terms        terms of service
 *   /eula         the custom EULA given to App Store Connect
 *   /support      support + contact (App Store requires a support URL)
 *   /android      the Android preview for friends (noindex, unlisted)
 *   /robots.txt   crawl policy for the WHOLE host, API paths included
 *   /sitemap.xml  the HTML routes above, and nothing the origin serves
 *   /llms.txt     the site summarised for a language model
 *   /favicon.svg, /apple-touch-icon.png, /og.png   the icon and the social card
 *
 * The visual system is a port of the apps' design tokens
 * (apps/apple/HQChat/Helpers/Design/Tokens.swift), documented in
 * docs/product/design-system.md. Three of its rules are load-bearing and easy
 * to break by accident:
 *   - --purple measures 3.22:1 and must never be used for text, only for
 *     borders and fills. Violet text uses --purple-light.
 *   - nothing is drawn smaller than 12px.
 *   - chrome (the bar, controls, labels, headings) is drawn lowercase; prose is
 *     written and drawn in sentence case.
 */

/* ── Where this site lives, and the one host it admits to ──────────────────
 * hqchat.app is the site's address. Everything that states an address — the
 * canonical, og:url, every <loc> in the sitemap, the Sitemap: line in
 * robots.txt — says so, absolutely: a relative canonical is valid HTML that
 * silently does nothing, which is the worst combination a tag can have.
 *
 * ⚠️ THE OTHER HOSTS. This Worker is also routed on www.hqchat.app, and would
 * answer on any other name the edge ever sends it. A request arriving on one
 * is answered with a 301 here, not with the page — two hosts serving the same
 * markup is the duplicate-content problem a canonical tag only half-solves.
 *
 * That redirect is safe ONLY because the edge routes this Worker to EXACT
 * marketing paths (var.worker_paths). Every request it can possibly see on the
 * old host is a page. The API on that host — /auth, /mqtt, /donate/checkout,
 * /stripe/webhook, /health — never reaches this code and must never be routed
 * to it, or the redirect would start answering API calls with a 301 to a host
 * that has no API on it. Widening those routes to "/*" is the way to cause
 * that, which is the third reason infra/terraform refuses a glob.
 */
const CANONICAL_HOST = "hqchat.app";
const SITE_ORIGIN = `https://${CANONICAL_HOST}`;

/**
 * Hosts where "not canonical" means "not deployed", so the 301 must not fire.
 *
 * `wrangler dev` serves on localhost and a workers.dev preview serves on
 * *.workers.dev; without this carve-out both would answer every path with a
 * redirect to production, and local iteration on the site would consist of
 * watching the browser leave.
 */
const isDevHost = (host) =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".workers.dev");

/* ── The app, as the App Store has it ──────────────────────────────────────
 * Shipped 2026-09-16. The listing is called "hqChat" — capital C, because that
 * is the name on the store record and a store record is not ours to lowercase.
 * Everywhere the product speaks for itself it is still "hqchat"; the two are
 * the same app and the legal pages say so in as many words.
 *
 * ⚠️ The App Store listing is the iPhone and iPad app. The macOS build has its
 * own bundle id (`martin.rougeron.DissQus`) and no store record of its own, so
 * nothing on this site may offer this link as a way to get it.
 *
 * APP_STORE_ID is the numeric track id. It appears twice for two different
 * jobs: in the download URL, and in the `apple-itunes-app` meta that draws the
 * Smart App Banner at the top of Safari on iOS. Both need it; neither is
 * derivable from the other.
 */
const APP_STORE_ID = "6786412967";
const APP_STORE_NAME = "hqChat";
const APP_MIN_IOS = "18.5";
const APP_RELEASED = "2026-09-16";

// Where someone actually gets the app. This was empty for as long as there was
// nothing behind it, and the page said so rather than linking at a promise.
const DOWNLOAD_URL = `https://apps.apple.com/app/hqchat/id${APP_STORE_ID}`;

/**
 * ── Donation tiers ────────────────────────────────────────────────────────
 * Labels only: no Stripe price id appears in this file. Each button posts an
 * index (`tier0`, `tier1`, …, or `once`) into the operator's
 * `STRIPE_DONATION_PRICE_IDS`, and the server resolves it
 * (services/server/src/server/donate.ts), so a fork never inherits buttons
 * pointed at someone else's prices.
 *
 * These arrays must have the same length and low-to-high order as the
 * environment's `donations.monthlyPriceIds`; site.test.mjs checks it. The
 * labels are display-only; Stripe is authoritative for what is charged.
 */
const TIERS = [{ label: "€2 / month" }, { label: "€5 / month" }, { label: "€15 / month" }];
// A FIXED amount, not a donor-chosen one. Set `custom_unit_amount` on the Price
// in Stripe if that should change — and change the copy with it, because
// several sentences on this site currently name the number.
const ONE_TIME = { label: "€10 once" };

const CONTACT_EMAIL = "support@martinrougeron.me";

/**
 * ── The Android preview ───────────────────────────────────────────────────
 * Before Google Play's testing, friends install the app from an APK that
 * .github/workflows/android-preview.yml builds from main and publishes as the
 * GitHub release `android-preview`, replaced on every run, so this link never
 * changes. android.test.mjs checks that the workflow names the same tag and
 * file. The page is unlisted: noindex, out of the sitemap and the nav.
 */
const ANDROID_PREVIEW_TAG = "android-preview";
const ANDROID_PREVIEW_APK = "hqchat-android-preview.apk";
const ANDROID_MIN = "12";

/**
 * ── Where the code is ─────────────────────────────────────────────────────
 * Both halves are public, in one repository: two builds, two toolchains, only
 * the wire format in common. Every link on the site is built from these three
 * constants.
 *
 * ⚠️ Licensing is not symmetric, and nothing on this site may imply it is. The
 * server, the core and the infrastructure carry AGPL-3.0; the apps carry
 * PolyForm Strict, which makes them source you can read and build, not source
 * licensed for redistribution. The copy says "open source" of the AGPL half and
 * of the project as a place where all the code is public, and "published" or
 * "readable" of the apps, in the same breath wherever the first is said.
 */
const ORG_URL = "https://github.com/HQChat/HQCHAT";
const ANDROID_APK_URL = `${ORG_URL}/releases/download/${ANDROID_PREVIEW_TAG}/${ANDROID_PREVIEW_APK}`;
const ANDROID_RELEASE_URL = `${ORG_URL}/releases/tag/${ANDROID_PREVIEW_TAG}`;
const CLIENT_REPO = `${ORG_URL}/tree/main/apps/apple`;
const SERVER_REPO = `${ORG_URL}/tree/main/services/server`;
const LAST_UPDATED = "December 19, 2026";

/**
 * The social card: what a link to the site looks like when it is shared. The
 * address is absolute because a relative og:image is ignored. The bytes are
 * OG_PNG, at the end of this file.
 */
const OG_IMAGE_URL = `${SITE_ORIGIN}/og.png`;
const OG_IMAGE_ALT = "hqChat: the open-source messenger with post-quantum encryption and no phone number";

/* ── What it costs to run ──────────────────────────────────────────────────
 * Published because the whole argument of this site is that it takes the
 * careful option and says so. A donation page that will not say what the money
 * is for is asking to be trusted about the one thing it could simply show.
 *
 * Figures are monthly and approximate, in USD, and deliberately rounded rather
 * than precise — an exact number here would go stale within a billing cycle and
 * be worse for being wrong. Update them when the bill changes.
 */
const COSTS = [
  ["DigitalOcean droplet — production, London", "$18"],
  ["DigitalOcean droplet — pre-prod", "$18"],
  ["DigitalOcean Managed Postgres (single node)", "$15"],
  ["Apple Developer Program ($99/yr)", "$8"],
  ["Domain", "$1"],
  ["Cloudflare — DNS, the Worker serving this page, R2", "$0"],
  ["Sentry — crash reporting", "$0"],
];
const COSTS_TOTAL = "about $60 a month";

/**
 * Where Stripe Checkout lives, and why this constant exists on a page that
 * never fetches it.
 *
 * The donate buttons POST to /donate/checkout, which answers 302 →
 * checkout.stripe.com. `form-action` is enforced ACROSS THAT REDIRECT, and it
 * is checked against the CSP of the document that submitted the form — this
 * one — not against the CSP of the 302. Omit the Stripe origin here and the
 * browser drops the redirect silently: the server logs a healthy 302, the page
 * simply does not move, and the only evidence is a console line nobody reads.
 *
 * That is not hypothetical; it already happened once. The postmortem is in
 * services/server/src/server/donate.ts, whose CHECKOUT_ORIGIN this must
 * match. It cannot be imported across the package boundary, so test/site.test.mjs
 * reads that file and asserts the two strings are equal. If Checkout ever moves
 * to a custom domain, that test fails instead of the button going quiet.
 */
const CHECKOUT_ORIGIN = "https://checkout.stripe.com";

const CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  `form-action 'self' ${CHECKOUT_ORIGIN}`,
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

/* ── The visual system, ported from the apps' design tokens ─────────────────
 * Values are those of apps/apple/HQChat/Helpers/Design/Tokens.swift, documented
 * in docs/product/design-system.md. The site keeps the app's rules: a flat dark
 * ground, solid `surface` cards, squares and hairlines, and controls drawn as
 * key caps (a fill and an outline). Chrome is mono and lowercase, like the app;
 * prose is the system sans in sentence case, because a page is read, not
 * operated. There is no gradient, glow or scanline layer: text never sits on
 * anything but a flat fill.
 */

const CSS = `
:root{
  --bg:#101116; --screen:#070809; --panel:#0a0b10;
  --surface:#15161c; --surface-border:rgba(255,255,255,.12);
  --control:#22242d; --control-border:rgba(255,255,255,.34); --control-off:#1a1b21;
  --green:#16c46e; --green-bright:#1bd676; --green-deep:#0f7d49; --green-pale:#7fe6b0;
  --purple:#7b2ff7; --purple-light:#a06bff;
  --warning:#ffb23b; --danger:#ff5a3c; --danger-light:#ff8a72;
  --text-primary:#eef0f3; --text-second:#a3a5af; --text-dim:#9a9ca6; --text-faint:#9092a0;
  --text-on-card:#cdcfd6; --text-off:#8a8c96; --on-green:#06140c;
  --ink-green-bubble:#eafff4; --ink-grey-bubble:#dfe1e8;
  --hairline:rgba(255,255,255,.10); --fill-soft:rgba(255,255,255,.04);
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
  --ui:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
}
*{box-sizing:border-box}

/* The app has one appearance: no prefers-color-scheme block, and an explicit
   ground so nothing shows through from the host. */
html{background:var(--bg); -webkit-text-size-adjust:100%}
body{
  margin:0; background:var(--bg); color:var(--text-on-card);
  font-family:var(--ui); font-size:17px; line-height:1.6; min-height:100vh;
  -webkit-font-smoothing:antialiased;
}
@keyframes blink{from{opacity:1}to{opacity:.15}}
/* The cursor is the one perpetual animation, and it holds still on request. */
@media (prefers-reduced-motion:reduce){
  .cursor{animation:none}
  *{transition:none !important}
}

.wrap{max-width:920px; margin:0 auto; padding:0 20px 72px}
.skip{position:absolute; left:-9999px}
.skip:focus{left:16px; top:8px; z-index:3; background:var(--screen); padding:8px 12px}

/* ── the header: the app's prompt, then the pages ───────────────────────── */
.bar{
  background:var(--screen); border-bottom:1px solid var(--hairline); padding:4px 20px;
  display:flex; align-items:center; gap:0 18px; flex-wrap:wrap; font-family:var(--mono);
}
.prompt{font-size:15px; white-space:nowrap; text-decoration:none; padding:12px 0}
.prompt b{color:var(--green); font-weight:700}
.prompt .p{color:var(--text-dim)}
.prompt .seg{color:var(--purple-light); font-weight:600}
.cursor{color:var(--green); animation:blink .5s ease-in-out infinite alternate}
.bar nav{margin-left:auto; display:flex; align-items:center; flex-wrap:wrap; gap:0 2px}
.bar nav a{color:var(--text-second); text-decoration:none; font-size:14px; padding:12px 9px}
.bar nav a:hover{color:var(--text-primary)}
.bar nav a[aria-current]{color:var(--green)}
.bar nav a.cap{color:var(--text-primary); min-height:36px; padding:0 12px; margin-left:8px; font-size:14px}

/* ── type ───────────────────────────────────────────────────────────────── */
/* A bare URL in mono is ~350px wide and will push a 320px viewport sideways.
   'anywhere' is the only value that also shrinks min-content, which is what a
   grid track measures, so links get it and prose does not. */
a{color:var(--green); overflow-wrap:anywhere; text-underline-offset:3px}
a:hover{color:var(--green-bright)}
a:focus-visible,button:focus-visible{outline:2px solid var(--green-pale); outline-offset:3px}
p,li,.cmd,.note{overflow-wrap:break-word}

/* Headings are written in sentence case, which is what a search result and a
   screen reader get, and drawn lowercase, which is the app's voice. */
h1,h2,h3{color:var(--text-primary); font-weight:700; letter-spacing:-.015em; line-height:1.2;
  margin:0 0 12px; text-transform:lowercase; text-wrap:balance}
h1{font-size:clamp(30px,4.6vw,42px); letter-spacing:-.025em; line-height:1.12}
h2{font-size:26px} h3{font-size:19px}
p{margin:0 0 16px; max-width:68ch}
ul,ol{margin:0 0 16px; padding-left:22px; max-width:68ch}
li{margin:6px 0}
strong,b{color:var(--text-primary)}
code{font-family:var(--mono); color:var(--green-pale); font-size:.88em}
hr{border:0; border-top:1px dashed var(--hairline); margin:36px 0}
.ui{font-family:var(--ui)}
.lede{font-size:19px; line-height:1.55; color:var(--text-on-card); max-width:60ch}
.note{font-family:var(--mono); color:var(--text-faint); font-size:13px; line-height:1.6}
.lbl{display:block; font-family:var(--mono); font-size:13px; font-weight:600;
  text-transform:lowercase; color:var(--text-second); margin:0 0 8px}
.updated{font-family:var(--mono); color:var(--text-faint); font-size:13px; margin:0 0 26px}

/* ── sections ───────────────────────────────────────────────────────────── */
.block{padding:44px 0 28px; border-top:1px dashed var(--hairline)}
.block > h2{margin-bottom:16px}
.more{font-family:var(--mono); font-size:15px}
.sec{margin:0 0 8px; padding:34px 0 6px}
.cmd{font-family:var(--mono); font-size:13px; color:var(--text-faint); margin:0 0 16px}
.cmd::before{content:"$ "; color:var(--green); font-weight:700}
.cmd em{color:var(--purple-light); font-style:normal}

/* ── controls are key caps: a fill and an outline, never bare text ──────── */
.cap,.btn,button{
  display:inline-flex; align-items:center; justify-content:center; gap:8px;
  min-height:48px; padding:0 20px; border-radius:0; cursor:pointer;
  font-family:var(--mono); font-size:15px; font-weight:600; text-transform:lowercase;
  text-decoration:none; color:var(--text-primary); background:var(--control);
  border:1px solid var(--control-border);
}
.cap:hover,button:hover{border-color:var(--text-primary); color:var(--text-primary)}
.cap:active,.btn:active,button:active{opacity:.7}
.cap.go,.btn{color:var(--on-green); background:var(--green); border-color:var(--green-bright);
  font-weight:700}
.cap.go:hover,.btn:hover{background:var(--green-bright); color:var(--on-green)}
.cap.off{color:var(--text-off); background:var(--control-off); border-color:var(--hairline);
  cursor:default}
.caps{display:flex; flex-wrap:wrap; gap:10px; margin:22px 0 12px}
.hero .cap{padding:0 16px}
/* The donate tiers: neutral caps in a row that shares its width evenly. */
form{margin:18px 0 10px; display:flex; flex-wrap:wrap; gap:10px}
form button{min-width:132px; flex:1 1 auto}
.price{color:var(--text-primary); font-weight:700}
.cta{margin:20px 0 4px; max-width:none}
.cta .sub{display:block; margin:8px 0 0}

/* ── cards: solid, square, hairlined ────────────────────────────────────── */
.card{position:relative; background:var(--surface); border:1px solid var(--surface-border);
  padding:16px 18px; margin:0 0 16px}
.card > :last-child{margin-bottom:0}
.card.acc{border-color:rgba(22,196,110,.45); border-left:2px solid var(--green)}
.card.vio{border-color:rgba(123,47,247,.55); border-left:2px solid var(--purple)}
.card.warn{border-color:rgba(255,178,59,.40); border-left:2px solid var(--warning)}

/* Corner brackets mark a selected card in the app. Two on the box, two on the
   empty <i> it carries, because a box only has two pseudo-elements. */
.brk::before,.brk::after,.brk > i:first-child::before,.brk > i:first-child::after{
  content:""; position:absolute; width:11px; height:11px; border:2px solid var(--green);
}
.brk::before{top:-1px; left:-1px; border-right:0; border-bottom:0}
.brk::after{bottom:-1px; right:-1px; border-left:0; border-top:0}
.brk > i:first-child::before{top:-1px; right:-1px; border-left:0; border-bottom:0}
.brk > i:first-child::after{bottom:-1px; left:-1px; border-right:0; border-top:0}

/* ── a group of rows, as in the app's settings and contact screens ──────── */
.group{list-style:none; padding:0; max-width:none; background:var(--surface);
  border:1px solid var(--surface-border); margin:0 0 16px}
.group > li{display:grid; grid-template-columns:44px minmax(0,1fr); gap:4px 14px;
  padding:14px 16px; margin:0; border-top:1px solid var(--hairline); align-content:start}
.group > li:first-child{border-top:0}
.tile{grid-row:span 2; width:44px; height:44px; display:grid; place-items:center;
  background:var(--control); border:1px solid var(--control-border);
  font-family:var(--mono); font-size:14px; font-weight:700; color:var(--green)}
.group h3{font-size:17px; margin:0; text-transform:none; letter-spacing:0}
.group p{margin:0; font-size:15.5px; line-height:1.5; max-width:none}
.group.two{display:grid; grid-template-columns:1fr 1fr}
.group.two > li:nth-child(2){border-top:0}
.group.two > li:nth-child(odd){border-right:1px solid var(--hairline)}
/* Rows with a control on the right: where to get the app. */
.group.get > li{grid-template-columns:minmax(0,1fr) auto}
.group.get h3,.group.get p{grid-column:1}
.group.get .cap{grid-column:2; grid-row:1 / span 2; align-self:center; min-width:250px}

/* The promises: three statements, each a heading and its terms. */
.vows{list-style:none; padding:0; max-width:none; margin:0 0 16px;
  border-left:2px solid var(--green)}
.vows > li{padding:4px 0 4px 20px; margin:0 0 22px}
.vows > li:last-child{margin-bottom:0}
.vows h3{margin:0 0 6px}
.vows p{margin:0}

/* ── wide things scroll inside themselves, never the page ───────────────── */
.scroll{overflow-x:auto; -webkit-overflow-scrolling:touch; margin:0 0 16px;
  border:1px solid var(--surface-border); background:var(--panel)}
pre{margin:0; padding:16px 18px; font-family:var(--mono); font-size:12.5px;
  line-height:1.55; color:var(--text-second); white-space:pre}
pre b{color:var(--green); font-weight:600}
pre u{color:var(--purple-light); text-decoration:none}
pre s{color:var(--text-faint); text-decoration:none}
.scroll.code pre{font-size:13.5px; color:var(--text-on-card)}

table{border-collapse:collapse; width:100%; font-size:15px; line-height:1.5; min-width:560px}
th,td{border:1px solid var(--hairline); padding:9px 12px; text-align:left; vertical-align:top}
th{font-family:var(--mono); color:var(--text-second); font-weight:600; font-size:13px;
  text-transform:lowercase; background:var(--surface)}
td{color:var(--text-on-card)}
td b{color:var(--text-primary)}
.yes{color:var(--green)} .no{color:var(--danger-light)}
table.cmp{min-width:860px}
table.cmp thead th{text-transform:none}
table.cmp th[scope=row]{color:var(--text-primary); font-family:var(--ui); font-size:15px;
  text-transform:none; min-width:150px}
table.cmp td:nth-child(2),table.cmp thead th:nth-child(2){background:rgba(22,196,110,.07)}

/* The monthly bill: a receipt, not a matrix, so borderless and no 560px floor. */
table.costs{min-width:0; font-size:15px; margin:0 0 12px}
table.costs td{border:0; border-bottom:1px solid var(--hairline); padding:7px 0}
table.costs tr:last-child td{border-bottom:0}
table.costs td:last-child{text-align:right; white-space:nowrap; padding-left:14px;
  font-family:var(--mono); color:var(--text-primary)}

ul.bare{list-style:none; padding-left:0}
ul.bare li{padding-left:22px; position:relative}
ul.bare li::before{content:"—"; position:absolute; left:0; color:var(--green-deep)}

/* ── hero: the claim on the left, the app on the right ──────────────────── */
.hero{display:grid; grid-template-columns:minmax(0,1fr) 340px; gap:44px;
  align-items:center; padding:52px 0 48px}
.brand{display:flex; align-items:center; gap:12px; margin:0 0 22px}
.mark{width:40px; height:40px; background:var(--panel); border:1px solid var(--surface-border);
  display:grid; grid-template-columns:repeat(3,1fr); gap:2px; padding:7px}
.mark span{background:rgba(255,255,255,.09)}
.mark span.g{background:var(--green)}
.mark span.v{background:var(--purple)}
.word{font-size:24px; letter-spacing:-.03em; color:#fff; margin:0; line-height:1}
.word span{font-weight:300} .word strong{font-weight:700; color:#fff}
.online{margin:0}
.online i{display:inline-block; width:7px; height:7px; border-radius:50%; margin:0 8px 1px 0;
  background:var(--green)}

/* The conversation screen, drawn from the app's own parts: the one-bar header,
   square bubbles, the composer. A picture, so it is one image to a reader. */
.phone{position:relative; width:100%; max-width:340px; justify-self:end; background:var(--bg);
  border:1px solid var(--surface-border); font-family:var(--mono); font-size:13px}
.ph-head{display:flex; align-items:center; gap:10px; background:var(--screen);
  border-bottom:1px solid var(--hairline); padding:10px 12px}
.ph-back{color:var(--text-primary); font-size:20px; line-height:1}
.ph-av{position:relative; width:32px; height:32px; border-radius:50%; display:grid;
  place-items:center; background:rgba(123,47,247,.25); border:1px solid var(--purple);
  color:var(--text-primary); font-weight:700}
.ph-av i{position:absolute; right:-1px; bottom:-1px; width:9px; height:9px; border-radius:50%;
  background:var(--green); border:2px solid var(--screen)}
.ph-who{flex:1; min-width:0; line-height:1.3}
.ph-who b{display:block; font-family:var(--ui); font-size:15px}
.ph-who small{font-size:12px; color:var(--green)}
.ph-head svg{width:20px; height:20px; fill:none; stroke-width:1.8; stroke-linecap:square}
.ph-body{padding:14px 12px 6px; display:flex; flex-direction:column; gap:10px}
.ph-day{align-self:center; margin:0; font-size:12px; color:var(--text-faint)}
.ph-msg{max-width:82%; margin:0}
.ph-msg span{display:block; padding:8px 11px; font-family:var(--ui); font-size:15px;
  line-height:1.4; background:var(--surface); border:1px solid var(--surface-border);
  color:var(--ink-grey-bubble)}
.ph-msg small{display:block; margin-top:3px; font-size:12px; color:var(--text-faint)}
.ph-msg.out{align-self:flex-end; text-align:right}
.ph-msg.out span{text-align:left; background:#12281d; border-color:rgba(22,196,110,.45);
  color:var(--ink-green-bubble)}
.ph-comp{display:flex; align-items:center; gap:10px; background:var(--screen);
  border-top:1px solid var(--hairline); padding:10px 12px; margin-top:8px}
.ph-comp b{color:var(--green)}
.ph-comp span{flex:1; color:var(--text-faint)}
.ph-comp i{font-style:normal; font-weight:700; color:var(--on-green); background:var(--green);
  border:1px solid var(--green-bright); padding:6px 12px}

/* ── two columns, deliberately uneven ───────────────────────────────────── */
.grid{display:grid; grid-template-columns:1.35fr .95fr; gap:16px; align-items:start}
.grid.flip{grid-template-columns:.85fr 1.4fr}
.grid.even{grid-template-columns:1fr 1fr}
.indent{margin-left:24px}

footer{border-top:1px dashed var(--hairline); margin-top:44px; padding-top:26px;
  font-family:var(--mono); font-size:14px; color:var(--text-faint)}
footer nav{display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:18px; margin:0 0 22px}
footer nav b{display:block; color:var(--text-second); font-weight:600; margin:0 0 6px}
footer nav a{display:block; color:var(--text-on-card); text-decoration:none; padding:5px 0}
footer nav a:hover{color:var(--green)}
footer p{font-size:13px; max-width:none; margin:0 0 6px}

/* ── long documents: the legal pages, the write-ups ─────────────────────── */
.doc{max-width:72ch; padding-top:40px}
.doc h2{margin:34px 0 10px}
.doc h3{margin:24px 0 8px}
.announcement{white-space:normal; margin:0 0 26px}
.doc textarea,.doc input{width:100%; font:inherit; color:var(--text-on-card);
  background:var(--control-off); border:1px solid var(--control-border); border-radius:0; padding:10px}
.doc form button{flex:0 0 auto}
.faq h3{margin:26px 0 6px; text-transform:none}

@media (max-width:760px){
  body{font-size:16px}
  .wrap{padding:0 16px 56px}
  .bar{padding:4px 16px}
  .bar nav{margin-left:-9px; width:100%}
  .hero{grid-template-columns:1fr; gap:32px; padding:36px 0 40px}
  .phone{justify-self:start}
  .grid,.grid.flip,.grid.even,.group.two{grid-template-columns:1fr}
  .group.two > li:nth-child(2){border-top:1px solid var(--hairline)}
  .group.two > li:nth-child(odd){border-right:0}
  .group.get > li{grid-template-columns:1fr}
  .group.get .cap{grid-column:1; grid-row:auto; justify-self:start; margin-top:8px}
  .indent{margin-left:0}
  footer nav{grid-template-columns:1fr 1fr}
  h2{font-size:23px}
}
`;

/* ── components ──────────────────────────────────────────────────────────── */

/**
 * The 3x3 mark: two lit cells, green top-right and violet bottom-left.
 * Decorative (`aria-hidden`): the wordmark beside it carries the name.
 */
const MARK = `<div class="mark" aria-hidden="true">
  <span></span><span></span><span class="g"></span>
  <span></span><span></span><span></span>
  <span class="v"></span><span></span><span></span>
</div>`;

/** The mark and the wordmark. The home page's <h1> is the sentence under it. */
const BRAND = `<div class="brand">${MARK}<p class="word"><span>hq</span><strong>chat</strong></p></div>`;

/** hqchat:~/<path>$ █, the prompt every screen in the app wears; here it is also the way home. */
const prompt = (path) =>
  `<a class="prompt" href="/" aria-label="hqChat home"><b>hqchat</b><span class="p">:~/</span>` +
  `<span class="seg">${path}</span><span class="p">$</span> <span class="cursor" aria-hidden="true">█</span></a>`;

/**
 * The pages a visitor chooses between. The legal pages are in the footer: they
 * are looked for, not browsed.
 */
const NAV = [
  ["", "home"],
  ["security", "security"],
  ["open-source", "open source"],
  ["compare", "compare"],
  ["faq", "faq"],
  ["donate", "donate"],
];

const bar = (path) => `<header class="bar">${prompt(path)}
  <nav aria-label="main">${NAV.map(
    ([to, label]) => `<a href="/${to}"${to === path ? ' aria-current="page"' : ""}>${label}</a>`,
  ).join("")}<a class="cap" href="${ORG_URL}">github</a></nav>
</header>`;

/** A section of a long write-up: the command that would print it, then the output. */
const sec = (cmd, body) => `<section class="sec"><p class="cmd" aria-hidden="true">${cmd}</p>${body}</section>`;

/** A section of a page a visitor reads: a real heading, then the content. */
const block = (id, heading, body) => `<section class="block" id="${id}"><h2>${heading}</h2>${body}</section>`;

const scroll = (inner) => `<div class="scroll">${inner}</div>`;

/** Commands a reader may copy. */
const code = (text) => `<div class="scroll code"><pre>${text}</pre></div>`;

/**
 * Attribute escaping, for the places where copy is interpolated into an
 * attribute. A description that grew a quote would otherwise end the attribute
 * and put prose into the tag.
 */
const attr = (v) =>
  String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Markup to the plain text a machine-readable field wants. */
const plain = (markup) =>
  String(markup)
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/\s+/g, " ")
    .trim();

/**
 * A structured-data block. `type="application/ld+json"` is data: the HTML
 * parser does not execute it, CSP does not gate it, and the site still runs no
 * JavaScript. `<` is escaped so no value can close the element early.
 */
const ld = (data) =>
  `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", ...data }).replace(/</g, "\\u003c")}</script>`;

const AUTHOR_ID = `${SITE_ORIGIN}/#author`;
const APP_ID = `${SITE_ORIGIN}/#app`;
const CODE_ID = `${SITE_ORIGIN}/#code`;

/** What the app does, in the words the home page uses; also the structured data's featureList. */
const FEATURES = [
  "end-to-end encrypted one-to-one messages",
  "end-to-end encrypted photos and videos",
  "post-quantum HQC-256 key agreement",
  "AES-256-GCM message encryption",
  "a username instead of a phone number or an email address",
  "safety numbers and QR code key verification",
  "Face ID or passcode lock",
  "block and report on every contact",
  "notifications with no message content",
  "open-source server you can run yourself (AGPL-3.0)",
  "opt-in AI replies from the @helper account (Claude Haiku, by Anthropic)",
];

/**
 * Structured data for the home page: who publishes the site, the app, and the
 * source code, each stated once and linked by id.
 *
 * Two things are absent on purpose, because structured data that overstates is
 * worse than none: `aggregateRating` (the listing has no ratings to report) and
 * `softwareVersion` (it changes with every release and nothing here would
 * notice).
 */
const HOME_LD = ld({
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${SITE_ORIGIN}/#website`,
      url: `${SITE_ORIGIN}/`,
      name: "hqChat",
      alternateName: "hqchat",
      description: "An open-source, post-quantum end-to-end encrypted messenger with no phone number.",
      inLanguage: "en",
      publisher: { "@id": AUTHOR_ID },
    },
    {
      "@type": "Person",
      "@id": AUTHOR_ID,
      name: "Martin Rougeron",
      url: `${SITE_ORIGIN}/`,
      sameAs: [ORG_URL],
    },
    {
      "@type": "MobileApplication",
      "@id": APP_ID,
      name: APP_STORE_NAME,
      alternateName: "hqchat",
      description:
        "A free, open-source messenger for private one-to-one conversations: end-to-end " +
        "encrypted with post-quantum HQC-256 key agreement, and no phone number or email address.",
      applicationCategory: "SocialNetworkingApplication",
      applicationSubCategory: "Encrypted messenger",
      operatingSystem: `iOS ${APP_MIN_IOS} or later`,
      url: `${SITE_ORIGIN}/`,
      image: OG_IMAGE_URL,
      downloadUrl: DOWNLOAD_URL,
      installUrl: DOWNLOAD_URL,
      sameAs: [DOWNLOAD_URL, ORG_URL],
      datePublished: APP_RELEASED,
      isAccessibleForFree: true,
      author: { "@id": AUTHOR_ID },
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "EUR",
        availability: "https://schema.org/InStock",
      },
      featureList: FEATURES,
      privacyPolicy: `${SITE_ORIGIN}/privacy`,
    },
    {
      "@type": "SoftwareSourceCode",
      "@id": CODE_ID,
      name: "hqChat source code",
      codeRepository: ORG_URL,
      url: `${SITE_ORIGIN}/open-source`,
      license: "https://www.gnu.org/licenses/agpl-3.0.html",
      programmingLanguage: ["Rust", "Swift", "Kotlin", "TypeScript"],
      targetProduct: { "@id": APP_ID },
      author: { "@id": AUTHOR_ID },
    },
  ],
});

/** Where a page sits under the home page, for a search result's breadcrumb. */
const crumbsLd = (name, url) =>
  ld({
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "hqChat", item: `${SITE_ORIGIN}/` },
      { "@type": "ListItem", position: 2, name, item: url },
    ],
  });

/**
 * Every page's head and frame.
 *
 * `path` does double duty: it is the segment the prompt draws in the bar and
 * the URL the canonical points at, so the two cannot drift apart.
 *
 * `title` is the whole <title> when it names hqChat, and gets the name after it
 * when it does not. `desc` is per page and required: one description reused
 * across pages tells a crawler they are duplicates. `data` is the page's own
 * structured data, after the breadcrumb every indexable sub-page carries.
 */
const shell = ({ title, path, desc, indexable = true, data = "" }, inner) => {
  const url = `${SITE_ORIGIN}/${path}`;
  const full = title.includes("hqChat") ? title : `${title} · hqChat`;
  const structured = path === "" ? HOME_LD : indexable ? crumbsLd(title, url) + data : "";
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${full}</title>
<meta name="description" content="${attr(desc)}">
<meta name="robots" content="${indexable ? "index, follow, max-image-preview:large, max-snippet:-1" : "noindex, follow"}">
${
  indexable
    ? `<link rel="canonical" href="${url}">
`
    : ""
}<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#070809">
<meta name="apple-itunes-app" content="app-id=${APP_STORE_ID}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="hqChat">
<meta property="og:locale" content="en_US">
<meta property="og:title" content="${attr(full)}">
<meta property="og:description" content="${attr(desc)}">
<meta property="og:image" content="${OG_IMAGE_URL}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${attr(OG_IMAGE_ALT)}">
${
  indexable
    ? `<meta property="og:url" content="${url}">
`
    : ""
}<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${attr(full)}">
<meta name="twitter:description" content="${attr(desc)}">
<meta name="twitter:image" content="${OG_IMAGE_URL}">
${structured ? `${structured}\n` : ""}<style>${CSS}</style>
</head><body><a class="skip" href="#main">skip to the page</a>${bar(path)}<main class="wrap" id="main">${inner}${FOOTER}</main></body></html>`;
};

const FOOTER = `<footer>
  <nav aria-label="site">
    <div><b>hqchat</b><a href="/">home</a><a href="/security">security</a><a href="/compare">compare</a><a href="/faq">faq</a></div>
    <div><b>the code</b><a href="${ORG_URL}">github</a><a href="/open-source">open source</a><a href="/crypto">the protocol</a></div>
    <div><b>the project</b><a href="/donate">donate</a><a href="/supporters">supporters</a><a href="/support">support</a><a href="${DOWNLOAD_URL}">app store</a></div>
    <div><b>legal</b><a href="/privacy">privacy</a><a href="/terms">terms</a><a href="/eula">eula</a></div>
  </nav>
  <p>hqChat is free and independent. The server and the cryptographic core are open source under
  AGPL-3.0; the apps' source is published to be read and built.</p>
  <p><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
</footer>`;

/**
 * The donate control. A plain cross-document form POST to the origin's
 * /donate/checkout, which is same-origin with this page: the Worker and the
 * API answer on the same host, and /donate/* below the bare path is not a
 * Worker route (infra/terraform/cloudflare.tf).
 *
 * There are no inputs. Stripe collects everything at checkout, including the
 * optional name for the supporters page, so nothing anyone types about
 * themselves passes through our server
 * (services/server/src/server/donate.ts).
 */
const DONATE_FORM = `<form method="POST" action="/donate/checkout">
  ${TIERS.map((t, i) => `<button type="submit" name="choice" value="tier${i}">${t.label}</button>`).join("")}
  <button type="submit" name="choice" value="once">${ONE_TIME.label}</button>
</form>`;

const donateNote = () =>
  `<p class="note">a donation buys nothing: everyone has the whole app either way.
   stripe takes it from here; there is nothing to fill in on this site.</p>`;

/**
 * Where to get the app, one row per platform.
 *
 * It names the devices, because the App Store listing is the iPhone and iPad
 * app, and it says free without saying "free tier", because there are no
 * tiers. Android has no public link until the Play listing exists: the preview
 * at /android is for invited testers and stays unlisted. The Mac build has no
 * store record, so nothing here offers the App Store link as a way to get it.
 */
const downloadBlock = () => `<ul class="group get">
  <li><h3>iPhone and iPad</h3><p>Free on the App Store, for iOS ${APP_MIN_IOS} or later. Every feature is in it and
    there is nothing to buy inside it.</p>
    <a class="cap go" href="${DOWNLOAD_URL}">get ${APP_STORE_NAME} on the app store</a></li>
  <li><h3>Android</h3><p>Coming to Google Play, for Android ${ANDROID_MIN} or later. It talks to the same people
    as the iPhone app.</p>
    <span class="cap off">coming soon</span></li>
  <li><h3>Mac, Windows and Linux</h3><p>Not released. The Mac app is in the repository and builds from source;
    there is no web version.</p>
    <a class="cap" href="/open-source">build it from source</a></li>
</ul>`;

/* ── diagrams ────────────────────────────────────────────────────────────── */

/** Mutual encapsulation. Not a Diffie–Hellman, and there is no initiator. */
const HANDSHAKE = `<pre>  alice                        <s># bob can be offline until the challenge</s>           bob
    │                                                                              │
    │  <b>1.</b> fetch bob's record, and <u>CHECK sha256(record) == the id you have</u>          │
    │     <s># record = identity_pk ‖ prekey_root ‖ epoch: a swapped one fails here</s>   │
    │                                                                              │
    │  <b>2.</b> claim this week's bundle <b>{medium_pk, index, path, onetime_pk?}</b>           │
    │     <u>CHECK path leads to prekey_root</u> and the week is live on your clock       │
    │                                                                              │
    │  <b>3.</b> encapsulate to ALL of them                                               │
    │       (ct_id, ss_id) = <b>Encap(identity_pk)</b>   <s># only bob can decapsulate</s>       │
    │       (ct_mt, ss_mt) = <b>Encap(medium_pk)</b>     <s># forward secrecy, wiped weekly</s>  │
    │       (ct_ot, ss_ot) = <b>Encap(onetime_pk)</b>    <s># forward secrecy, single use</s>    │
    │                                                                              │
    │  <b>root₀ = HKDF(ss_id ‖ ss_mt ‖ ss_ot?, "hqchat/v2/init/root")</b>                 │
    │                                                                              │
    │  ── <b>init</b> {record, ct_id, ct_mt, index, ct_ot?, rk} + a sealed message ──▶    │
    │       <s>to</s> <u>u/bob/inbox</u> <s>— queued by the broker until he connects</s>                │
    │                                             <u>CHECK sha256(record) == sender</u>   │
    │                                                     decapsulate all three    │
    │                                                     derive the same root₀    │
    │                                                     <b>and then HOLD it</b>         │
    │                                                                              │
    │  ◀────────── <b>challenge</b> {nonce} <s>on</s> <u>h/{hash}</u> <s>— 60s to answer</s> ───────────────   │
    │       <s># ct_c = Encap(alice's identity_pk): only alice can decapsulate</s>        │
    │                                                                              │
    │  <b>proof = HKDF(ss_c, "hqchat/handshake/v3" ‖ nonce ‖ bob_id ‖ alice_id ‖ T)</b>   │
    │       <s># T = SHA-256 of the init: binds the proof to that one init</s>            │
    │                                                                              │
    │  ────────────────────────── <b>proof</b> ───────────────────────────────────────▶   │
    │                                                     constant-time compare,   │
    │                                                     <b>now</b> accept the init      │
    │                                                                              │
    ▼                                                                              ▼

  three secrets, not one. the server can withhold a one-time key and force the
  medium-term fallback — that shortens a forward-secrecy window. it cannot
  substitute the identity key or a medium-term prekey, because your <b>id is a
  hash of both</b>: of the key, and of the root of a tree over 512 weekly prekeys
  made with it. a prekey with no path to that root is refused before use.

  HQC is a KEM, not a signature scheme, so prekeys cannot be signed. following
  PQXDH they do not need to be: a substituted prekey yields nothing without
  ss_id, which is why there is no post-quantum signature scheme in the build.</pre>`;

/** A KEM ratchet: root chain stepped by encapsulation, symmetric chain per message. */
const RATCHET = `<pre>  <b>the root chain</b> — steps on a direction flip
  ┌────────────────────────────────────────────────────────────────────────────┐
  │  <b>(root', ck) = HKDF(root ‖ ss, "hqchat/v2/root")</b>                           │
  │                                                                            │
  │  the new root depends on the old one. someone who learns the state at      │
  │  step n cannot run it <s>backwards</s>; someone who missed a step cannot rejoin   │
  │  from later ciphertexts alone.                                             │
  └────────────────────────────┬───────────────────────────────────────────────┘
                               │   <s># a DH ratchet cannot be transliterated: with a</s>
                               │   <s># KEM the encapsulator picks the secret, so a step</s>
                               │   <s># carries a fresh ratchet key AND a ciphertext</s>
          ┌────────────────────┘
          │
  <b>the message chain</b> — every message
          │
          ├─ msg 0   mk = <b>HKDF(ck,"msg")</b> ──▶ AES-256-GCM ──▶ ck = <b>HKDF(ck,"ck")</b>
          ├─ msg 1   mk = <b>HKDF(ck,"msg")</b> ──▶ AES-256-GCM ──▶ ck = <b>HKDF(ck,"ck")</b>
          ├─ msg 2   ...                                    <s>the old ck is destroyed</s>
          ▼
    one-way. a device seized at message 40 cannot work backwards to message 3.

  <b>when it steps.</b> a step costs a public key (7237 B) plus a ciphertext
  (14421 B) — <b>21658 B</b> of key material, which v2 spells as about 29 kB of base64
  and v3 sends as itself. stepping on every flip is strongest and is what Signal
  does; on a phone that is a step per turn. so a flip steps when the chain has run
  <b>32 messages</b> or lived <b>15 minutes</b>, whichever comes first — and always on the
  responder's first reply, where the ratchet actually starts turning. a chain that
  has sent nothing is never stepped off: there is nothing on it to rotate away from.

  <s># the clock was 60 seconds until september 2026, and that was tuned for a fast</s>
  <s># exchange, where a step is nearly free. in the pattern messaging actually has —</s>
  <s># replies minutes apart — EVERY message crossed the threshold and carried a full</s>
  <s># step: a 40-character message that should be a ~300-byte frame became a ~29 kB</s>
  <s># one. at 15 minutes a chain steps on VOLUME inside a conversation and on</s>
  <s># ELAPSED TIME between them, which is the shape the cost profile wants.</s>

  those two numbers <s>are</s> the post-compromise-security window: at most <b>32 messages</b>,
  or <b>15 minutes</b> of an idle conversation, before a compromise heals. widening
  either widens that window. they are not tuning knobs picked for feel.</pre>`;

/** The v3 frame: the canonical header is the frame's own prefix, so it IS the AAD. */
const WIRE = `<pre>  <s><b>v2</b> — JSON carrying base64, and a SECOND encoding beside it</s>
  ┌────────────────────────────────────────────────────────────────────────────┐
  │  <s>{"v":2,"t":"msg","sender":"64 hex","cid":"32 hex","n":7,…}</s>                │
  │                                                                            │
  │  <s>the AAD was not this text. it was a netstring of a fixed field order,</s>    │
  │  <s>written by hand twice — once in Swift, once in TypeScript — beside a</s>     │
  │  <s>JSON encoding produced by two different libraries.</s>                       │
  │                                                                            │
  │  <b>deleted.</b> nothing reads it. a v2 frame is now refused like any other     │
  │  non-frame — which is what makes the recipient binding below mean          │
  │  anything, since an attacker avoiding it could just have sent v2.         │
  └────────────────────────────────────────────────────────────────────────────┘

  <b>the frame</b> — length-prefixed binary. all integers big-endian.
  ┌────────────────────────────────────────────────────────────────────────────┐
  │   0   magic      4 B    "HQCE"                                             │
  │   4   version    u8     3          <s># inside the AAD: a downgrade cannot be</s> │
  │   5   kind       u8     0 msg / 1 init                    <s># spelled</s>        │
  │   6   flags      u8     bit0 rk · bit1 kemCt · bit2 one-time               │
  │   7   sender     32 B   the client id, RAW  <s># v2 spent 64 characters</s>       │
  │  39   <b>to</b>         32 B   the RECIPIENT's client id — new in v3              │
  │  71   cid        16 B   the chain selector, raw                            │
  │  87   n          u32                                                       │
  │  91   pn         u32                                                       │
  │  95   msgIdLen   u8     1..128                                             │
  │  96   msgId      msgIdLen B, UTF-8                                         │
  │       [rk]       u32 len + bytes      [kemCt]  u32 len + bytes             │
  │       [init]     u32 len + senderPk, ctId, ctMt                            │
  │       [oneTime]  u32 len + ctOt, u32 otId                                  │
  ├────────────────────────────────────────────────────────────────────────────┤
  │       <u>── the header ends here; everything above IS the AAD ──</u>              │
  ├────────────────────────────────────────────────────────────────────────────┤
  │       payload    u32 len + ciphertext                                      │
  └────────────────────────────────────────────────────────────────────────────┘

  a receiver binds <b>frame.subarray(0, headerLength)</b> — the literal bytes that
  arrived. there is no second encoding, so there is nothing to keep in step.</pre>`;

/** REST for who you are, MQTT for what you say. Nothing else. */
const TOPOLOGY = `<pre>   iOS / macOS app
        │
        ├── <b>REST over TLS</b> ──────▶  auth + app-api  ──▶  postgres
        │    <s>who you are, who you talk to: handshake, username, friend graph</s>
        │
        └── <b>MQTT over WSS</b> ──────▶  EMQX broker
             <s>the conversations themselves — ciphertext only</s>
                                   │
                                   ├──▶ <u>cv/{random}</u>     the conversation, both members
                                   ├──▶ <u>u/{id}/inbox</u>    first contact, queued while offline
                                   ├──▶ <u>hs/{random}</u>     the challenge that authenticates it
                                   ├──▶ <u>u/{id}/graph</u>    "your friend list changed", nothing more
                                   │
                                   ├──▶ static ACL, <b>no wildcards</b>: a conversation id is its key
                                   └──▶ push-bridge ──▶ APNs ──▶ your device
                                        <s>sees a topic id, sends "New message"</s>

   two protocols, no third. the broker holds undelivered ciphertext in its own
   QoS-1 session — up to 1000 messages, for two hours offline — and nothing
   else does; there is no message table anywhere.</pre>`;

/* ── shared prose blocks, used on / and on /crypto ───────────────────────── */

const PRIMITIVES_TABLE = scroll(`<table>
<thead><tr><th>role</th><th>primitive</th><th>detail</th></tr></thead>
<tbody>
<tr><td>key agreement</td><td><b>HQC-256</b></td>
    <td>code-based KEM, NIST level 5. public key 7237 B · ciphertext 14421 B · shared secret 32 B.
        IND-CCA2, constant-time decapsulation with masked implicit rejection — a malformed
        ciphertext yields a pseudo-random secret rather than an error, so there is no
        decryption oracle to probe.</td></tr>
<tr><td>message encryption</td><td><b>AES-256-GCM</b></td>
    <td>12-byte random nonce, 16-byte tag, authenticated.</td></tr>
<tr><td>key derivation</td><td><b>HKDF-SHA-256</b></td>
    <td>32-byte outputs, domain-separated by <code>info</code>:
        <code>hqchat/v2/init/root</code>, <code>hqchat/v2/init/chain</code>,
        <code>hqchat/v2/root</code>, <code>hqchat/v2/chain</code>, <code>hqchat/v2/msg</code>,
        <code>hqchat/v2/ck</code> for the ratchet; <code>auth</code> for the server
        challenge and <code>hqchat/handshake/v3</code> for the peer one, so the two proofs
        can never be confused.</td></tr>
<tr><td>hashing</td><td><b>SHA-256</b></td>
    <td>topic derivation, safety numbers, and the hashes that stand in for tokens and
        email addresses in the database.</td></tr>
<tr><td>signatures</td><td><b>none</b></td>
    <td>authentication is a KEM challenge–response, not a signature scheme.</td></tr>
</tbody></table>`);

const NOT_HYBRID = `<div class="card vio">
  <span class="lbl">the part most products would not print</span>
  <p><strong>This is not a hybrid.</strong> The message layer is pure HQC — there is no
  X25519, no ML-KEM and no elliptic-curve exchange folded into the shared secret. Most
  post-quantum deployments ship a hybrid precisely so that a break in the new, less-studied
  algorithm still leaves a classical one standing. hqchat does not have that fallback.</p>
  <p>TLS sits underneath, but it is a separate layer rather than a composed one, and it is
  terminated at the edge rather than end-to-end — so it protects the hop, not the message.
  If HQC falls, the message layer falls. That is the honest shape of the trade, and you
  should weigh it before trusting this with anything that matters.</p>
</div>`;

const SERVER_TABLE = scroll(`<table>
<thead><tr><th>what the server holds</th><th>and what that means</th></tr></thead>
<tbody>
<tr><td class="no">✗ your messages</td>
    <td>Bodies are AES-256-GCM under keys derived on the two devices; no server component
        holds those keys or ever has. Nothing is stored server-side —
        undelivered ciphertext sits in the broker's own session, in memory: at most
        1000 messages, kept while you have been offline for under two hours.
        Past either limit the broker drops them, oldest first.
        <b>One exception, and it is yours to make:</b> if you report a message, your copy
        of that one message is uploaded with the report, and deleted after 90 days. The
        app says so on the screen where you send it. Nothing else moves a message body
        off your device, and nothing can do it without you.</td></tr>
<tr><td class="no">✗ the key exchange</td>
    <td>The HQC encapsulations travel inside the conversation topic, which the server routes
        but cannot open.</td></tr>
<tr><td class="no">✗ your email address</td>
    <td>Not in any form. This row used to say the database held
        <code>sha256(lowercased email)</code> to identify subscribers; the paywall it served
        is gone, and no address now reaches this server hashed or otherwise. Stripe holds
        what it needs to take a donation, and it is the only party that does.</td></tr>
<tr><td class="no">✗ your private keys</td>
    <td>Generated on device, stored in the Keychain behind biometrics, never transmitted.</td></tr>
<tr><td class="no">✗ your notification content</td>
    <td>The push bridge sees a topic hash and sends a generic "New message". It could not
        decrypt one if it wanted to.</td></tr>
<tr><td class="yes">✓ your public key and username</td>
    <td>The server <b>is</b> the directory — that is how anyone finds you. Lookup is exact-match
        only: there is nothing to browse and nothing to enumerate.</td></tr>
<tr><td class="yes">✓ your friend graph</td>
    <td>Stored as rows naming both client ids. An id is <code>sha256</code> of a public key, which
        makes it a commitment, not an anonymisation — anyone holding the key can derive it. We are
        not going to dress this up: those rows <b>are</b> the relationship, and a server compromise
        exposes them.</td></tr>
<tr><td class="yes">✓ topic names, sizes and timing</td>
    <td>Cloudflare terminates TLS and sees the same. End-to-end encrypted is not the same
        claim as unobserved, and we are not making the second one.</td></tr>
</tbody></table>`);

const LIMITS = `
<div class="card warn"><span class="lbl">first contact is trust-on-first-use</span>
  <p class="ui">The first time you add someone, their key is accepted as given. Safety numbers
  and a QR code let you compare keys out of band, and a key change raises a banner — but
  verification is optional and most people skip it. Substitution at first contact is
  <b>visible to someone who checks</b>, not <b>prevented</b>. We do not claim MITM protection.</p></div>

<div class="card warn"><span class="lbl">endpoint compromise beats all of this</span>
  <p class="ui">If someone has your unlocked device, the cryptography is beside the point.
  The project's own threat model reaches the same conclusion: server compromise costs
  metadata and ciphertext, and everything that is left sits on the endpoint and on first
  contact.</p></div>

<div class="card warn"><span class="lbl">no third-party audit</span>
  <p class="ui">There have been standing self-assessments against OWASP ASVS and MASVS. There
  is now some dynamic testing too: the
  two parsers that read the network before anything authenticates it are fuzzed against each
  other, and one command runs a whole conversation — real HQC, real ratchet, both wire
  versions — through the compiled Swift. That has found real bugs, and the wire section above
  names four of them. But it is our own testing. <strong>No penetration test, no load test,
  no external review, no third-party audit.</strong> Treat "audited" as a word we have not
  earned.</p>
  <p class="ui note">the Apple fuzzer's default driver is also coverage-blind — Apple's
  toolchain ships no libFuzzer runtime — so out of the box it is a random walk around a seed
  corpus rather than a guided search. that is a real limit and it is written down.</p></div>

<div class="card warn"><span class="lbl">no recovery, and that cuts both ways</span>
  <p class="ui">Your identity is a keypair held on one device behind biometrics. There is no
  password reset, because there is no password, and no key escrow to reset it from. Lose the
  device and the identity and its history are gone. Re-enrolling Face ID currently destroys
  them too — a known issue, tracked as a release gate, not yet fixed.</p></div>

<div class="card warn"><span class="lbl">published source is not a verified binary</span>
  <p class="ui">The app's source is published; the build on your phone came from the App
  Store. <b>Nothing links the two.</b> The build is not reproducible, so reading the code
  tells you what this project wrote, not what was shipped to you — the same gap every
  store-distributed app has, named here rather than left for you to notice. If it matters,
  build it from the repository and run that instead.</p></div>

<div class="card warn"><span class="lbl">TLS pinning is not on</span>
  <p class="ui">The app carries pinning code, but ships with no pins configured, so today it
  uses ordinary system trust. Do not count on pinning until this line changes.</p></div>`;

/* ── people online ───────────────────────────────────────────────────────── */

/**
 * The front page's "people online" line, read from the server's
 * GET /usage/online (services/server/src/server/online.ts) at ONLINE_URL, a
 * plain binding Terraform sets. The server publishes the most people online at
 * once in the last quarter hour, changed once per quarter hour; this only
 * prints it. Without the binding, or
 * when the server is slow, down or says something odd, the page goes out
 * without the line rather than late or wrong.
 */
const ONLINE_SLOT = "<!--online-->";
const ONLINE_TIMEOUT_MS = 1500;
const ONLINE_CACHE_S = 60;

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

/** The count in a /usage/online answer, or null when it has none or is malformed. */
function onlineCount(feed) {
  const o = feed?.version === 2 ? feed.online : null;
  return o && isCount(o.count) ? o.count : null;
}

/** The line for a count; empty for none. Rendered from an integer only. */
function onlineLine(count) {
  if (count === null) return "";
  const who = count === 1 ? "1 person" : `${count} people`;
  return `<p class="note online"><i aria-hidden="true"></i>${who} online now · updated every 15 minutes</p>`;
}

async function onlineNow(env) {
  if (!env?.ONLINE_URL) return null;
  try {
    const res = await fetch(env.ONLINE_URL, {
      cf: { cacheTtl: ONLINE_CACHE_S, cacheEverything: true },
      signal: AbortSignal.timeout(ONLINE_TIMEOUT_MS),
    });
    return res.ok ? onlineCount(await res.json()) : null;
  } catch {
    return null;
  }
}

/* ── the pages ───────────────────────────────────────────────────────────── */

/** The day the promises on the home page were made; they are dated so they can be held. */
const PROMISED = "21 December 2026";

/**
 * The conversation screen, drawn from the app's own parts (the one-bar header,
 * square bubbles, the composer) rather than shipped as a screenshot: the CSP
 * admits no image host, and markup stays sharp at every size. It is a picture,
 * so it is `role="img"` with one description.
 */
const PHONE = `<div class="phone brk" role="img" aria-label="The hqChat conversation screen: a chat with a verified contact, messages marked delivered, and the message field."><i></i>
  <div class="ph-head">
    <span class="ph-back">‹</span>
    <span class="ph-av">a<i></i></span>
    <span class="ph-who"><b>@ada</b><small>live · e2e · verified</small></span>
    <svg viewBox="0 0 20 20" stroke="#16c46e"><path d="M3 6h14M3 14h14"/><rect x="6" y="4" width="3" height="4" fill="#070809"/><rect x="11" y="12" width="3" height="4" fill="#070809"/></svg>
    <svg viewBox="0 0 20 20" stroke="#eef0f3"><circle cx="8.5" cy="8.5" r="5"/><path d="M12.5 12.5 17 17"/></svg>
  </div>
  <div class="ph-body">
    <p class="ph-day">today</p>
    <p class="ph-msg"><span>are we still on for saturday?</span><small>09:41</small></p>
    <p class="ph-msg out"><span>yes. i'll send the address here, not by text</span><small>09:42 · delivered</small></p>
    <p class="ph-msg"><span>good. see you there</span><small>09:42</small></p>
  </div>
  <div class="ph-comp"><b>&gt;</b><span>type a message…</span><i>send</i></div>
</div>`;

/**
 * Questions and answers, written once: /faq prints all of them and builds its
 * structured data from them, and the home page prints the ones marked `home`.
 * Answers are markup; `plain` strips it for the structured data.
 */
const FAQ = [
  {
    title: "The basics",
    items: [
      {
        q: "What is hqChat?",
        a: `hqChat is a free messaging app for private one-to-one conversations. Messages, photos and
        videos are end-to-end encrypted, the keys are agreed with HQC-256, a post-quantum algorithm,
        and you sign up with a username instead of a phone number. The server and the cryptographic
        core are open source.`,
      },
      {
        q: "Is hqChat free?",
        home: true,
        a: `Yes. Every feature is free for everyone: there are no ads, no in-app purchases and no paid
        tier. The servers cost ${COSTS_TOTAL} and are paid for by voluntary
        <a href="/donate">donations</a>, which unlock nothing.`,
      },
      {
        q: "Who makes hqChat?",
        a: `hqChat is built and run by one independent developer, Martin Rougeron. There is no company,
        no investor and no advertiser behind it.`,
      },
      {
        q: "Which devices does hqChat run on?",
        a: `iPhone and iPad today, free on the <a href="${DOWNLOAD_URL}">App Store</a>, for iOS
        ${APP_MIN_IOS} or later. An Android app is coming to Google Play. The Mac app builds from the
        source but is not released, and there is no web version.`,
      },
      {
        q: "Do I need a phone number or an email address?",
        home: true,
        a: `No. You choose a username and your phone creates a key pair; that is the whole account.
        hqChat never asks for a phone number, an email address or your contacts list.`,
      },
      {
        q: "How do I add someone?",
        a: `Type their exact username under contacts, then add contact, and send an invite. There is no
        directory to browse, so only people who know your username can find you. Once they accept, you
        can message each other at once.`,
      },
    ],
  },
  {
    title: "Privacy and security",
    items: [
      {
        q: "What does post-quantum encryption mean?",
        home: true,
        a: `Most messengers agree on keys with mathematics that a large enough quantum computer could
        break. Someone can record encrypted traffic today and decrypt it later, once such a computer
        exists; this is often called “harvest now, decrypt later”. Post-quantum algorithms are
        designed to resist that. hqChat uses one, HQC-256, for every key exchange.`,
      },
      {
        q: "What is HQC-256?",
        a: `HQC is a key-encapsulation mechanism built on error-correcting codes. NIST selected it for
        standardisation in March 2025, as a second post-quantum key-encapsulation mechanism alongside
        ML-KEM. hqChat uses its strongest parameter set, HQC-256 (NIST security level 5), to agree on
        keys, and AES-256-GCM to encrypt the messages themselves.`,
      },
      {
        q: "Is hqChat's encryption a hybrid of classical and post-quantum algorithms?",
        a: `No, it is not a hybrid. Many products combine a post-quantum algorithm with a classical one,
        so that a flaw in the newer algorithm still leaves the older one standing. hqChat's message
        layer uses HQC-256 alone: if HQC were broken, the message layer would be too. We say so
        plainly so you can weigh it.`,
      },
      {
        q: "Can hqChat read my messages?",
        home: true,
        a: `No. Messages are encrypted on your device and only the other person's device holds the key
        that opens them; the server relays ciphertext it cannot read. The one exception is yours to
        make: when you report a message, your copy of that one message is sent with the report.`,
      },
      {
        q: "What can the hqChat server see?",
        a: `Your username and public key, who your contacts are, and when and how much data moves. It
        does not see what you write, your private keys, a phone number or an email address. The
        <a href="/security#server">security page</a> has the whole list.`,
      },
      {
        q: "Has hqChat been independently audited?",
        a: `Not yet. The code is public and the project tests and reviews it, but there has been no
        third-party audit and no penetration test. Weigh that before trusting it with anything that
        matters.`,
      },
      {
        q: "What happens if I lose my phone?",
        a: `Your identity is a key that exists only on your device, and there is no recovery: no
        password to reset and no backup held by us. A new phone means a new identity, and your
        contacts add you again.`,
      },
      {
        q: "Can I use one account on several devices?",
        a: `Not yet. An identity lives on one device.`,
      },
      {
        q: "How do I know I am talking to the right person?",
        a: `Open the contact and compare the safety number, or scan their QR code, in person or over
        another channel. The conversation header then shows the contact as verified, and a contact
        whose key changes is flagged.`,
      },
    ],
  },
  {
    title: "Open source",
    items: [
      {
        q: "Is hqChat open source?",
        a: `The server, the cryptographic core and the infrastructure are open source under AGPL-3.0,
        and everything is in <a href="${ORG_URL}">one public GitHub repository</a>. The apps' source
        is published there too, under a licence (PolyForm Strict) that lets anyone read, build and
        check them but not redistribute them. The <a href="/open-source">open source page</a> has the
        details.`,
      },
      {
        q: "Can I run my own hqChat server?",
        a: `Yes. The server is AGPL-3.0, and the app can join a server you run: enter its address as
        the home server when you create a profile. The app does not need rebuilding.`,
      },
    ],
  },
  {
    title: "Features",
    items: [
      {
        q: "Does hqChat have group chats or calls?",
        a: `No. hqChat does one-to-one text, photos and videos. There are no group chats, no voice or
        video calls and no voice notes. If you need those today, another messenger is a better fit;
        the <a href="/compare">comparison</a> says which.`,
      },
      {
        q: "How do photos and videos work in hqChat?",
        a: `They are encrypted on your device before they are uploaded. Nothing a contact sends is
        downloaded until you switch on photos or videos for that contact, each file is opened in a
        sandbox, and a check that runs only on your device blurs what it rates sensitive.`,
      },
      {
        q: "What is @helper, and does hqChat use AI?",
        a: `Every new account starts with one contact, @helper, an account run by the project that
        answers questions about the app. It replies with AI (Claude Haiku, by Anthropic) only after
        you send it <code>/ai on</code>; from then on, the text you send in that one chat goes to
        Anthropic to write the reply. Your other chats, your contacts and your keys never reach it,
        and <code>/ai off</code> stops it.`,
      },
      {
        q: "Does hqChat show read receipts or typing indicators?",
        a: `No. You see whether a message was sent and delivered. Nobody sees whether you have read
        theirs or whether you are typing.`,
      },
    ],
  },
  {
    title: "Your account and the project",
    items: [
      {
        q: "How do I delete my hqChat account?",
        a: `In the app: settings, then account, then delete my account. It removes the account from
        the server and from your device, and it cannot be undone.`,
      },
      {
        q: "How is hqChat funded?",
        a: `By <a href="/donate">donations</a> made on this site. A donation unlocks nothing; it helps
        pay a server bill that is published line by line.`,
      },
      {
        q: "How does hqChat compare with Signal?",
        a: `Signal has group chats, calls, years of independent review and a hybrid post-quantum
        protocol, and it needs a phone number to register. hqChat needs only a username and lets you
        run your own server, but it is younger, much smaller, unaudited and limited to one-to-one
        conversations. The <a href="/compare">comparison page</a> has the full table.`,
      },
    ],
  },
];

const HOME_FAQ = FAQ.flatMap((group) => group.items).filter((item) => item.home);

const homePage = shell(
  {
    title: "hqChat · open-source post-quantum messenger, no phone number",
    path: "",
    desc:
      "hqChat is a free, open-source messenger for iPhone and iPad. End-to-end encrypted with " +
      "post-quantum HQC-256, no phone number, no ads. Android is coming.",
  },
  `
<section class="hero">
  <div>
    ${BRAND}
    <h1>The open-source messenger with post-quantum encryption and no phone number</h1>
    <p class="lede">hqChat is a free app for private one-to-one conversations. Messages, photos and
    videos are end-to-end encrypted with keys built to hold against quantum computers, you sign up
    with a username and nothing else, and all of the code is on GitHub.</p>
    <div class="caps">
      <a class="cap go" href="${DOWNLOAD_URL}">get ${APP_STORE_NAME} on the app store</a>
      <a class="cap" href="${ORG_URL}">the code on github</a>
    </div>
    <p class="note">free, for iPhone and iPad with iOS ${APP_MIN_IOS} or later. android is coming to
    google play.</p>
    ${ONLINE_SLOT}
  </div>
  ${PHONE}
</section>

${block(
  "about",
  "What hqChat is",
  `
  <p>hqChat is a messenger for conversations that should stay between two people. There is no
  phone number to hand over, no address book to upload and no profile to fill in: you pick a
  username, your phone makes a key pair, and that key is your identity.</p>
  <p>It is built and run by one independent developer, Martin Rougeron, with no company, no
  investor and no advertiser behind it. It started as a question: can a whole messenger, from
  the key exchange up to the apps, be built on post-quantum cryptography alone and be published
  for anyone to check? This is the answer so far, and it is a working app that people use.</p>
  <p>It is small on purpose. hqChat does one-to-one conversations and tries to do them
  carefully. If you need group chats or calls today, it is not the right app yet, and
  <a href="/compare">the comparison</a> says so.</p>`,
)}

${block(
  "features",
  "What the app does",
  `
  <ul class="group two">
    <li><span class="tile" aria-hidden="true">&gt;_</span><h3>Messages between two people</h3>
      <p>Encrypted on your device before they leave it. Each message shows sent and delivered;
      there are no read receipts and no typing indicator.</p></li>
    <li><span class="tile" aria-hidden="true">[]</span><h3>Photos and videos</h3>
      <p>Encrypted before upload. Nothing a contact sends is downloaded until you allow it for
      that contact, and each file is opened in a sandbox.</p></li>
    <li><span class="tile" aria-hidden="true">@</span><h3>A username, not a phone number</h3>
      <p>Friends find you by typing your exact username. There is no directory to browse and no
      contact list to upload.</p></li>
    <li><span class="tile" aria-hidden="true">##</span><h3>Proof of who you are talking to</h3>
      <p>Compare a safety number or scan a QR code. The conversation shows whether a contact is
      verified, and flags a key that changes.</p></li>
    <li><span class="tile" aria-hidden="true">**</span><h3>Locked with Face ID or your passcode</h3>
      <p>Your keys stay in the device's protected storage. The app locks when it leaves the
      screen and covers itself in the app switcher.</p></li>
    <li><span class="tile" aria-hidden="true">!</span><h3>Block and report, in one place</h3>
      <p>Every contact has one screen with verify, block, report and remove. A report sends
      only the message you choose.</p></li>
    <li><span class="tile" aria-hidden="true">ai</span><h3>@helper, with AI only if you ask</h3>
      <p>A first contact that answers questions about the app. Its AI replies are off until you
      send <code>/ai on</code>, and only that one chat is shared.</p></li>
    <li><span class="tile" aria-hidden="true">~/</span><h3>Your own server, if you want one</h3>
      <p>The server is open source. Run one, and the app joins it from a setting, with no
      rebuild.</p></li>
  </ul>
  <p class="note">not in the app: no group chats, no calls and no voice notes. no web version.
  notifications say only "new message".</p>`,
)}

${block(
  "promises",
  "Three promises",
  `
  <p>Features change. These do not, and they are written down so you can hold us to them.</p>
  <ul class="vows">
    <li><h3>hqChat stays free</h3>
      <p>Every feature, for everyone. No ads, no in-app purchases and no paid tier, now or
      later. Donations pay the server bill and unlock nothing.</p></li>
    <li><h3>No phone number, no email, no tracking</h3>
      <p>We will never ask for a phone number or an email address to use hqChat. The app and
      this site carry no analytics and no advertising trackers, and we will never sell your
      data or pass it to advertisers. Two things reach another company only when you switch
      them on yourself: crash reports, and your chat with @helper once you turn on its AI
      replies.</p></li>
    <li><h3>The code stays public</h3>
      <p>The apps' source stays published, and the server stays open source under AGPL-3.0. If
      we ever let you down, you can read exactly what changed and run your own server
      instead.</p></li>
  </ul>
  <p class="note">promised on ${PROMISED}.</p>`,
)}

${block(
  "protection",
  "How it protects you",
  `
  <div class="grid">
    <div>
      <p><strong>Only the two of you hold the keys.</strong> Messages are encrypted on your
      device with AES-256-GCM and opened on the other person's. The server passes along
      ciphertext it has no key for.</p>
      <p><strong>Post-quantum from the first message.</strong> Keys are agreed with HQC-256, an
      algorithm NIST selected for standardisation, so a recording of today's traffic is not
      something a future quantum computer can open. The keys keep changing as you talk, which
      limits what one stolen key can reveal.</p>
      <p><strong>The server knows little, and we say what.</strong> It sees your username, who
      your contacts are, and when data moves. It never sees what you write.</p>
      <p class="more"><a href="/security">how hqChat protects your messages</a></p>
    </div>
    <div class="card warn"><span class="lbl">what you should know first</span>
      <ul class="bare">
        <li>There has been no independent audit yet.</li>
        <li>The encryption is HQC-256 alone, not a hybrid with an older algorithm.</li>
        <li>Lose your phone and the account is gone: there is no recovery.</li>
      </ul>
      <p class="more"><a href="/security#limits">all the limits</a></p>
    </div>
  </div>`,
)}

${block(
  "open-source",
  "Open source, on GitHub",
  `
  <p>All of hqChat is in one public repository: the apps, the server, the cryptography and the
  infrastructure it runs on. A claim on this page is a claim you can check against the code.</p>
  <p>The server and the Rust core that does the encryption are open source under AGPL-3.0: use
  them, change them, run your own. The apps' source is published so anyone can read it, build
  it and compare it with what we say; its licence does not allow redistributing the apps.</p>
  <div class="caps">
    <a class="cap" href="${ORG_URL}">HQChat/HQCHAT on github</a>
    <a class="cap" href="/open-source">what is in the repository</a>
  </div>`,
)}

${block(
  "questions",
  "Common questions",
  `
  <div class="faq">
  ${HOME_FAQ.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  ")}
  </div>
  <p class="more"><a href="/faq">all the questions</a></p>`,
)}

${block(
  "costs",
  "What it costs, and who pays",
  `
  <div class="grid">
    <div>
      <p>hqChat has no revenue, because everything that could earn it would cost you your
      privacy. It runs on donations. <strong>A donation unlocks nothing</strong>: everyone has
      the whole app either way, so give only if you want it to exist.</p>
      ${DONATE_FORM}
      ${donateNote()}
      <p class="more"><a href="/donate">why hqChat asks for donations</a></p>
    </div>
    <div class="card">
      <span class="lbl">the monthly bill</span>
      <table class="costs">
        ${COSTS.map(([what, amount]) => `<tr><td>${what}</td><td>${amount}</td></tr>`).join("")}
      </table>
      <p class="note">${COSTS_TOTAL}, and roughly fixed: more people cost capacity, not money.</p>
    </div>
  </div>`,
)}

${block("get", "Get hqChat", downloadBlock())}
`,
);

/* ── /security ───────────────────────────────────────────────────────────────
 * The plain-language account of what protects a message, for someone deciding
 * whether to trust the app. /crypto is the same subject for someone who wants
 * the byte layout; this page links there instead of repeating it. The table of
 * what the server holds and the list of limits live here, in full.
 */
const securityPage = shell(
  {
    title: "How hqChat protects your messages",
    path: "security",
    desc:
      "What hqChat encrypts and how: end-to-end encryption with post-quantum HQC-256 and " +
      "AES-256-GCM, what the server can see, and the limits you should know.",
  },
  `<div class="doc">
  <h1>How hqChat protects your messages</h1>
  <p class="lede">The short version: only you and the person you are talking to can read what
  you send. This page says how, what the server can still see, and where the protection stops.</p>
</div>

${block(
  "end-to-end",
  "Encrypted on your device, opened on theirs",
  `
  <p>hqChat is end-to-end encrypted. Every message, photo and video is encrypted on your device
  with AES-256-GCM, under a key that exists only on your device and on your contact's. The
  server in the middle relays ciphertext. It holds no key that opens it, and never has.</p>
  <p>Notifications carry no content either: the push service is told that something arrived,
  and your phone shows “New message”.</p>`,
)}

${block(
  "post-quantum",
  "Built to hold against quantum computers",
  `
  <p>Two devices have to agree on a key before they can encrypt anything. Most messengers do
  that with elliptic-curve mathematics, which a large enough quantum computer would break. No
  such computer exists today, but encrypted traffic can be recorded now and decrypted when one
  does. That is the “harvest now, decrypt later” problem, and it matters for anything that
  should still be private in ten or twenty years.</p>
  <p>hqChat agrees on every key with <strong>HQC-256</strong>, a post-quantum
  key-encapsulation mechanism built on error-correcting codes. NIST selected HQC for
  standardisation in March 2025, and hqChat uses its strongest parameter set.</p>
  ${NOT_HYBRID}`,
)}

${block(
  "ratchet",
  "Keys that keep changing",
  `
  <p>One long-lived key would mean one theft reveals everything, past and future. So the first
  key is only a starting point. Each message is encrypted under its own key, derived one step
  further along a chain and then discarded, which gives <strong>forward secrecy</strong>: a key
  stolen today does not open yesterday's messages.</p>
  <p>The two devices also run a fresh HQC-256 exchange as the conversation goes on, which gives
  <strong>post-compromise security</strong>: a conversation heals after a key has leaked.</p>`,
)}

${block(
  "identity",
  "Your identity is a key, not an account",
  `
  <p>There is no password, phone number or email address behind an hqChat account. Your
  identity is a key pair made on your phone and kept in its protected storage, behind Face ID
  or your passcode. It is never sent anywhere.</p>
  <p>That has a cost, and it is deliberate: nobody can reset your account, us included, so
  nobody can be talked into handing it to someone else. If you lose the device, the identity is
  gone.</p>
  <p>To be sure a contact is who they say, compare the <strong>safety number</strong> on their
  screen with the one on yours, or scan their QR code. The app shows whether each contact is
  verified, and marks a contact whose key changes.</p>`,
)}

${block(
  "media",
  "Photos and videos",
  `
  <p>Photos and videos are encrypted on your device before they are uploaded, and the key
  travels inside the encrypted conversation. Receiving them is your choice, per contact: nothing
  a contact sends is downloaded until you switch on photos or videos from that person.</p>
  <p>Image and video files are a classic way to attack a phone, so each file is opened in a
  sandbox, away from your keys and messages. A check that runs only on your device blurs what
  it rates sensitive, and tells no one.</p>`,
)}

${block(
  "server",
  "What the server sees, and what it does not",
  `
  <p>The server is a relay and a directory. “It cannot read your messages” is true, and
  narrower than “it knows nothing about you”, so here is the whole list.</p>
  ${SERVER_TABLE}`,
)}

${block(
  "limits",
  "Limits you should know",
  `
  <p>Anything that claims to protect you should say where it stops. These come from the
  project's own threat model.</p>
  ${LIMITS}`,
)}

${block(
  "more",
  "Check it yourself",
  `
  <p>Everything above describes code you can read. The <a href="/crypto">protocol write-up</a>
  has the handshake, the ratchet and the wire format in detail, and the
  <a href="${ORG_URL}">repository</a> has the code itself.</p>
  <p>Found a security problem? Report it privately through a
  <a href="${ORG_URL}/security/advisories/new">GitHub security advisory</a>, or by email to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. Research done in good faith is
  welcome.</p>`,
)}
`,
);

/* ── /open-source ────────────────────────────────────────────────────────────
 * The page for the repository: what is in it, under which licence, and how to
 * build and run it.
 *
 * ⚠️ The licences are not the same, and nothing here may blur them: the server,
 * the core and the infrastructure are AGPL-3.0, which is open source; the apps
 * are PolyForm Strict, which is source anyone can read and build, not source
 * licensed for redistribution. "Open source" is said of the first group and of
 * the project as a place where all the code is public, never of the apps'
 * licence. LICENSING.md is the authority.
 */
const openSourcePage = shell(
  {
    title: "hqChat is open source on GitHub",
    path: "open-source",
    desc:
      "All of hqChat's code is in one public GitHub repository: an AGPL-3.0 server and Rust " +
      "core you can run yourself, and app source you can read and build.",
    data: ld({
      "@type": "SoftwareSourceCode",
      name: "hqChat",
      description: "The hqChat messenger: apps, server, cryptographic core and infrastructure.",
      codeRepository: ORG_URL,
      url: `${SITE_ORIGIN}/open-source`,
      license: "https://www.gnu.org/licenses/agpl-3.0.html",
      programmingLanguage: ["Rust", "Swift", "Kotlin", "TypeScript"],
      author: { "@type": "Person", name: "Martin Rougeron" },
    }),
  },
  `<div class="doc">
  <h1>hqChat is open source, in one public repository</h1>
  <p class="lede">A private messenger asks for trust it cannot earn with words. So all of the
  code is public: the apps, the server, the cryptography and the infrastructure.</p>
  <div class="caps">
    <a class="cap go" href="${ORG_URL}">HQChat/HQCHAT on github</a>
    <a class="cap" href="${ORG_URL}/issues">report an issue</a>
  </div>
</div>

${block(
  "contents",
  "What is in the repository",
  scroll(`<table>
<thead><tr><th>path</th><th>what lives there</th></tr></thead>
<tbody>
<tr><td><code>core/</code></td><td>The Rust core: HQC-256, the encryption protocol and the client
  engine, with bindings for Swift, Kotlin and Node. Every app and the server run this same code.</td></tr>
<tr><td><code>native/hqc/</code></td><td>The HQC-256 implementation, built from a pinned upstream commit.</td></tr>
<tr><td><code>apps/apple/</code></td><td>The iPhone, iPad and Mac app, in Swift.</td></tr>
<tr><td><code>apps/kotlin/</code></td><td>The Android app, in Kotlin.</td></tr>
<tr><td><code>services/server/</code></td><td>The server: sign-in, contacts, key distribution and the
  rules for who may publish where.</td></tr>
<tr><td><code>services/bot/</code></td><td>@helper, an ordinary account that runs beside the server.</td></tr>
<tr><td><code>infra/</code></td><td>The infrastructure as code: Terraform, the NixOS hosts, the
  message broker's configuration and the deploy steps.</td></tr>
<tr><td><code>apps/site/</code></td><td>This website.</td></tr>
<tr><td><code>docs/</code></td><td>Architecture, the protocol, and the runbooks used to operate it.</td></tr>
</tbody></table>`),
)}

${block(
  "licences",
  "The licences, in plain words",
  `
  <p>Two licences, split by directory.</p>
  ${scroll(`<table>
<thead><tr><th>what</th><th>licence</th><th>what you may do</th></tr></thead>
<tbody>
<tr><td>The server, the Rust core, the HQC wrapper, the infrastructure, this site and the docs</td>
  <td><b>AGPL-3.0</b>, open source</td>
  <td>Use, change and run it, including as a service, as long as your changes stay AGPL.</td></tr>
<tr><td>The apps: <code>apps/apple/</code> and <code>apps/kotlin/</code></td>
  <td><b>PolyForm Strict 1.0.0</b>, source available</td>
  <td>Read it, build it and run it for any noncommercial purpose. No changed versions and no
  redistribution.</td></tr>
</tbody></table>`)}
  <p>The server is the part anyone should be able to run: hosting your own is the real answer
  to “why trust this server”. The apps are published so their encryption can be checked
  against the code, not so they can be cloned under another name. The repository's
  <a href="${ORG_URL}/blob/main/LICENSING.md">LICENSING.md</a> is the full statement.</p>`,
)}

${block(
  "build",
  "Build the app yourself",
  `
  <p>The app on your phone came from a store, and nothing ties a store build to the source: the
  build is not reproducible yet. If that matters to you, build it from the repository and run
  that instead. Everything runs inside <code>nix develop</code>, which pins every tool.</p>
  ${code(`git clone ${ORG_URL}
cd HQCHAT
nix develop
open apps/apple/HQChat.xcodeproj     # schemes: HQChat (macOS), HQChat iOS
bash apps/apple/verify.sh            # the whole Apple gate: builds, suites, UI tests`)}`,
)}

${block(
  "self-host",
  "Run your own server",
  `
  <p>A server needs one environment file: its domain, region and sizes. The Deploy workflow
  builds it, provisions it from an empty account, releases it and verifies it. No secret is
  committed to the repository.</p>
  <p>The app joins your server from a profile's home-server setting, with no rebuild. On a
  server you run, the helper's AI is off unless you give it your own key.</p>
  ${code(`core/hqchat-node/build.sh                                 # the core, as the addon the server loads
cd services && npm ci && npm run test:unit --workspaces   # the server's unit tests`)}
  <p class="more"><a href="${ORG_URL}/blob/main/docs/runbooks/deploy.md">the deploy runbook</a></p>`,
)}

${block(
  "contribute",
  "Take part",
  `
  <ul>
    <li><strong>Read it.</strong> A second pair of eyes on the protocol is the most useful thing
    this project can receive. The <a href="/crypto">protocol write-up</a> is the place to start.</li>
    <li><strong>Report what you find.</strong> Bugs go to
    <a href="${ORG_URL}/issues">GitHub issues</a>; security problems go to a private
    <a href="${ORG_URL}/security/advisories/new">security advisory</a>.</li>
    <li><strong>Star the repository</strong> if you want others to find it.</li>
  </ul>`,
)}
`,
);

/* ── /compare ────────────────────────────────────────────────────────────────
 * hqChat beside the messengers people already use.
 *
 * The page exists to help someone choose, including when the answer is another
 * app, so every row where hqChat is weaker is in the table. What it says of
 * other products is what their own publishers say of them; COMPARED is the
 * month it was last checked, and the page asks for corrections.
 */
const COMPARED = "December 2026";

const comparePage = shell(
  {
    title: "hqChat vs Signal, WhatsApp, Telegram, iMessage and SimpleX",
    path: "compare",
    desc:
      "hqChat next to Signal, WhatsApp, Telegram, iMessage and SimpleX: " +
      "sign-up, encryption, post-quantum protection, open source, and where hqChat is weaker.",
  },
  `<div class="doc">
  <h1>hqChat compared with other messengers</h1>
  <p class="lede">This page is here to help you choose, including when the right choice is not
  hqChat. For many people it will not be: it is young, small and one-to-one only.</p>
</div>

${block(
  "table",
  "Side by side",
  `${scroll(`<table class="cmp">
<thead><tr><th></th><th>hqChat</th><th>Signal</th><th>WhatsApp</th><th>Telegram</th><th>iMessage</th><th>SimpleX</th></tr></thead>
<tbody>
<tr><th scope="row">To sign up you give</th>
  <td>a username</td><td>a phone number</td><td>a phone number</td><td>a phone number</td>
  <td>an Apple Account</td><td>nothing</td></tr>
<tr><th scope="row">End-to-end encrypted by default</th>
  <td class="yes">yes</td><td class="yes">yes</td><td class="yes">yes</td>
  <td class="no">no, only in secret chats</td><td class="yes">yes</td><td class="yes">yes</td></tr>
<tr><th scope="row">Post-quantum key agreement</th>
  <td>yes, HQC-256 alone</td><td>yes, hybrid</td><td>not announced</td><td class="no">no</td>
  <td>yes, hybrid</td><td>yes, hybrid</td></tr>
<tr><th scope="row">Source code</th>
  <td>all public; server and core open source, apps readable</td>
  <td>open source, apps and server</td><td class="no">closed</td>
  <td>apps open source, server closed</td><td class="no">closed</td><td>open source</td></tr>
<tr><th scope="row">Run your own server</th>
  <td class="yes">yes</td><td class="no">no</td><td class="no">no</td><td class="no">no</td>
  <td class="no">no</td><td class="yes">yes</td></tr>
<tr><th scope="row">Group chats</th>
  <td class="no">no</td><td class="yes">yes</td><td class="yes">yes</td><td class="yes">yes</td>
  <td class="yes">yes</td><td class="yes">yes</td></tr>
<tr><th scope="row">Voice and video calls</th>
  <td class="no">no</td><td class="yes">yes</td><td class="yes">yes</td><td class="yes">yes</td>
  <td>through FaceTime</td><td class="yes">yes</td></tr>
<tr><th scope="row">Independent security audit</th>
  <td class="no">no</td><td class="yes">yes, and years of academic study</td>
  <td>of the protocol; the apps are closed</td><td>academic studies of its protocol</td>
  <td>academic analysis published by Apple</td><td class="yes">yes</td></tr>
<tr><th scope="row">Runs on</th>
  <td>iPhone and iPad; Android coming</td><td>phones and desktops</td><td>phones, desktops, web</td>
  <td>phones, desktops, web</td><td>Apple devices</td><td>phones and desktops</td></tr>
<tr><th scope="row">Who runs it</th>
  <td>one independent developer</td><td>a non-profit foundation</td><td>Meta</td>
  <td>a private company</td><td>Apple</td><td>a small company</td></tr>
<tr><th scope="row">How it is paid for</th>
  <td>donations</td><td>donations</td><td>Meta's business</td><td>ads and paid subscriptions</td>
  <td>Apple's devices</td><td>donations and investment</td></tr>
</tbody></table>`)}
  <p class="note">as we understand each product in ${COMPARED}, from what its own publisher
  says. if something here is wrong or out of date, write to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and it will be corrected.</p>`,
)}

${block(
  "elsewhere",
  "When another messenger is the better choice",
  `
  <ul>
    <li><strong>You need group chats, calls or voice notes.</strong> hqChat has none of them.
    Signal and SimpleX have all three and are open source.</li>
    <li><strong>You need software that outside experts have examined.</strong> hqChat has had no
    independent audit. Signal's protocol is the most studied in the field.</li>
    <li><strong>You want a hybrid of old and new cryptography.</strong> Signal, iMessage and
    SimpleX pair a post-quantum algorithm with a classical one. hqChat relies on HQC-256
    alone, which is a deliberate bet and a real risk.</li>
    <li><strong>Your contacts will not install another app.</strong> A messenger is only useful
    where your people are, and hqChat's network is small.</li>
    <li><strong>You need several devices or a desktop app.</strong> An hqChat identity lives on
    one phone.</li>
  </ul>`,
)}

${block(
  "here",
  "When hqChat may suit you",
  `
  <ul>
    <li><strong>You do not want to give a phone number.</strong> A username is all it takes, and
    there is no address book upload.</li>
    <li><strong>You care about “harvest now, decrypt later”.</strong> Every key exchange is
    post-quantum, from the first message.</li>
    <li><strong>You want an exit.</strong> The server is open source and the app can join one you
    run yourself.</li>
    <li><strong>You want something small and plain.</strong> One-to-one conversations, no ads, no
    feed, nothing to buy.</li>
  </ul>
  <div class="caps">
    <a class="cap go" href="${DOWNLOAD_URL}">get ${APP_STORE_NAME} on the app store</a>
    <a class="cap" href="/security">how it protects you</a>
  </div>`,
)}
`,
);

/* ── /faq ────────────────────────────────────────────────────────────────────
 * Every question in FAQ, as visible text, with the same questions as FAQPage
 * structured data: one array feeds both, so they cannot disagree.
 */
const faqPage = shell(
  {
    title: "hqChat questions and answers",
    path: "faq",
    desc:
      "Answers about hqChat: is it free, do you need a phone number, what post-quantum " +
      "encryption means, what the server sees, open source, groups, photos and AI.",
    data: ld({
      "@type": "FAQPage",
      mainEntity: FAQ.flatMap((group) => group.items).map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: { "@type": "Answer", text: plain(item.a) },
      })),
    }),
  },
  `<div class="doc faq">
  <h1>hqChat questions and answers</h1>
  <p class="lede">Short answers. Where a subject has its own page, the answer links to it.</p>
  ${FAQ.map(
    (group) =>
      `<h2>${group.title}</h2>\n  ${group.items.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  ")}`,
  ).join("\n  ")}
  <h2>Something else?</h2>
  <p>Write to <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>, or see
  <a href="/support">support</a>.</p>
</div>`,
);

/* ── /llms.txt ───────────────────────────────────────────────────────────────
 * The site for a language model: what hqChat is, the facts an answer about it
 * should get right (including the unflattering ones), and where each subject is
 * written up. Markdown, as the llms.txt convention asks. It states nothing the
 * pages do not.
 */
const LLMS_TXT = `# hqChat

> hqChat is a free, open-source messenger for private one-to-one conversations. Messages, photos and videos are end-to-end encrypted with post-quantum HQC-256 key agreement and AES-256-GCM. An account is a username and a key pair on the device: no phone number, no email address. It is built and run by one independent developer, Martin Rougeron, and funded by donations.

## Key facts

- Platforms: iPhone and iPad (iOS ${APP_MIN_IOS} or later), free on the App Store as "${APP_STORE_NAME}". An Android app is coming to Google Play. No web version; no released desktop app.
- Price: free. No ads, no in-app purchases, no paid tier. Donations unlock nothing.
- Sign-up: a username only. No phone number, no email address, no contact upload.
- Encryption: end-to-end. Key agreement is HQC-256 (a post-quantum key-encapsulation mechanism selected by NIST for standardisation in March 2025), messages are AES-256-GCM, with a ratchet for forward secrecy and post-compromise security.
- Not a hybrid: the message layer uses HQC-256 alone, with no classical algorithm beside it.
- Features: one-to-one text, photos and videos; safety numbers and QR code verification; Face ID or passcode lock; block and report; an optional @helper account whose AI replies (Claude Haiku, by Anthropic) are off until the user turns them on.
- Not available: group chats, voice and video calls, voice notes, read receipts, several devices per account.
- The server can see usernames, public keys, the contact graph, and the timing and size of traffic. It cannot read message content.
- Open source: the server, the Rust cryptographic core and the infrastructure are AGPL-3.0. The apps' source is public under PolyForm Strict 1.0.0 (read and build; no redistribution). Self-hosting the server is supported.
- Limits: no independent security audit; no account recovery if the device is lost; first contact is trust-on-first-use unless the safety number is verified.

## Pages

- [Home](${SITE_ORIGIN}/): what hqChat is, what the app does, and the project's three promises
- [Security](${SITE_ORIGIN}/security): how messages are protected, what the server sees, and the limits
- [The protocol](${SITE_ORIGIN}/crypto): the handshake, the ratchet and the wire format in detail
- [Open source](${SITE_ORIGIN}/open-source): the repository, the licences, building the app, running a server
- [Comparison](${SITE_ORIGIN}/compare): hqChat beside Signal, WhatsApp, Telegram, iMessage and SimpleX
- [Questions and answers](${SITE_ORIGIN}/faq)
- [Donate](${SITE_ORIGIN}/donate): what it costs to run, and who pays
- [Privacy policy](${SITE_ORIGIN}/privacy)
- [Support](${SITE_ORIGIN}/support)

## Source and downloads

- [GitHub repository](${ORG_URL})
- [App Store listing](${DOWNLOAD_URL})
`;

const AUTH_FLOW = `<pre>  app                                                         auth service
   │  POST /auth/init  { pk }                                      │
   │ ─────────────────────────────────────────────────────────────▶│
   │                                    <b>(ct, ss) = HQC.encap(pk)</b>   │
   │                                    stores <b>HKDF(ss,"auth")</b>     │
   │  { ct }                            <s>60s ttl, single use</s>       │
   │ ◀─────────────────────────────────────────────────────────────│
   │                                                               │
   │  <b>ss = HQC.decap(sk, ct)</b>                                       │
   │  POST /auth/verify  { <b>HKDF(ss,"auth")</b>, signing key }        │
   │ ─────────────────────────────────────────────────────────────▶│
   │                                    constant-time compare,     │
   │                                    consume the challenge,     │
   │  { session token, key id }         token stored as <b>sha256</b>     │
   │ ◀─────────────────────────────────────────────────────────────│

  a password would be a shared secret the server has to hold. this is a proof of
  possession instead: the client never returns ss or any decrypted bytes, only a
  derived value, so there is nothing here that works as a decryption oracle.</pre>`;

const cryptoPage = shell(
  {
    title: "How hqChat's post-quantum encryption protocol works",
    path: "crypto",
    desc:
      "How hqChat encrypts a message: HQC-256 encapsulation to an identity key and two " +
      "prekeys, a challenge-response first contact, and a re-keying ratchet.",
  },
  `
${sec(
  "cat crypto/README <em># the long version</em>",
  `
  <h1>how hqchat encrypts a message</h1>
  <p class="lede ui">The short version is on <a href="/security">the security page</a>. This is
  the same thing without the shortening, including the parts that are unresolved.</p>`,
)}

<hr>

${sec(
  "cat crypto/primitives",
  `
  <h2>what it is built from</h2>
  ${PRIMITIVES_TABLE}
  <h3>where HQC comes from</h3>
  <p>The implementation is the official reference implementation, pinned to a specific
  upstream commit and compiled into the app. It is deliberately held one commit behind
  upstream: the newer commit changes the bytes it produces, which would break interoperability
  between clients mid-conversation. A CI job watches upstream so that drift is a decision
  rather than a surprise.</p>
  <p>Key generation is deterministic from a 32-byte identity seed, which keeps the public key
  byte-stable across protocol migrations — that is what lets safety numbers and the friend
  graph survive a change to everything around them.</p>
  <p class="note">the compiled HQC binaries are committed to the repository and are not
  reproducibly built, so the link from source to artifact is trust rather than verification.
  it is written down in the threat model, and it is worth knowing. the wrapper around them is
  readable in the <a href="${CLIENT_REPO}">app source</a>.</p>
  ${NOT_HYBRID}`,
)}

${sec(
  "cat crypto/auth.txt <em># proving who you are, without a password</em>",
  `
  <h2>Signing in without a password</h2>
  <p>There are two handshakes in the system and they are easy to confuse. This is the first:
  a client proving to the server that it holds the private key for a public key. It is a KEM
  challenge–response.</p>
  ${scroll(AUTH_FLOW)}
  <p>Every MQTT connection afterwards is authorised by a fresh, single-use proof signed with
  an Ed25519 key that exists only in the app's memory; the server keeps its public half for
  twelve hours. A captured connection packet cannot be replayed.</p>`,
)}

${sec(
  "cat crypto/handshake.txt <em># two devices agreeing on a key</em>",
  `
  <h2>The handshake: two devices agreeing on a key</h2>
  <p>The second handshake, and the one that matters for confidentiality. The server is not a
  participant in it.</p>
  ${scroll(HANDSHAKE)}
  <h3>proving who started it</h3>
  <p>The three encapsulations above are all to the <em>responder's</em> keys, so what they
  demonstrate is that the responder holds its identity secret. Nothing in the frame ever
  demonstrated the reverse — an <code>init</code> is derived entirely from published values:
  a prekey bundle anyone may claim, and a <code>senderPk</code> anyone can fetch. Reproduced
  against this code, that let any accepted friend of A open a session with A while claiming
  to be a third party B, using only B's public key — and A's real conversation with B was
  dead from then on, because B's genuine <code>init</code> arrived afterwards and was refused
  as a replay.</p>
  <p>A KEM cannot fix that in one flight: encapsulation demonstrates the <em>recipient's</em>
  secret, never the sender's. X3DH gets it from a Diffie–Hellman that needs the initiator's
  key, and PQXDH keeps those DHs for exactly this reason. This project is HQC research, so it
  pays a round trip rather than adding a second primitive. The responder holds the
  <code>init</code>, encapsulates a challenge to the identity key the frame names — safe
  because the decoder has already refused any <code>init</code> whose sender record (key,
  prekey root, epoch) does not hash to its <code>sender</code>, so it <em>is</em> that peer's real key — and waits
  up to 60 seconds for:</p>
  ${scroll(`<pre>  <b>info</b>  = "hqchat/handshake/v3" ‖ nonce(32) ‖ challenger(32) ‖ prover(32) ‖ transcript(32)
  <b>proof</b> = HKDF-SHA256(ikm = ss, salt = "salt", info, 32)</pre>`)}
  <p>Every component is fixed-width, so there is nothing to delimit and no encoding for a
  Swift client and a TypeScript bot to disagree about. The nonce is freshness; binding both
  ids in a fixed order means a proof made for one pair cannot be presented to another, or
  replayed back at its own author. The <code>transcript</code> is a SHA-256 over the init
  itself — both ids, every ciphertext in it and the prekey week it used — which each side computes on its own and
  never sends. It binds the proof to <em>one</em> init: in v1 it was missing, so a forged init
  naming the initiator was released by the proof the initiator made for its real one. The prover answers only for a handshake it started, so
  this is not a standing decryption oracle for anyone who can reach the topic.</p>
  <p class="note">what it does not stop is a relay — someone who can both see the challenge
  and reach the real B could forward it. what stops that here is the transport: the exchange
  runs on <code>hs/{handshake_id}</code>, a random id only the two members are handed, on a
  broker that refuses wildcard subscriptions. a malicious server still can, and is outside
  what any of this defends: it mints the ids.</p>
  <h3>keeping it live</h3>
  <p>Re-establishing a channel is where this kind of protocol usually goes wrong in
  production, and it did here first. The rules that came out of that: both sides answer an
  <em>offer</em> and nobody answers an <em>answer</em>, or two devices ping-pong forever; each
  side caches its own ciphertext and re-sends that same one rather than generating a fresh
  one; and re-offers back off, because answering one costs the person at the other end a
  Face ID prompt.</p>`,
)}

${sec(
  "cat crypto/ratchet.txt",
  `
  <h2>The ratchet: keys that keep changing</h2>
  ${scroll(RATCHET)}
  <h3>messages that arrive late, or out of order</h3>
  <p>The receiver ratchets forward to the message it was handed and caches every key it
  skipped past, so a message that arrives after the ones behind it still opens. That cache is
  bounded — a few thousand keys — because an unbounded one is a memory-exhaustion attack
  wearing a feature's clothes. One previous epoch is kept receive-only as a grace window
  while a re-key settles.</p>
  <h3>the first chain, stated plainly</h3>
  <p>A conversation opens on the chain the initiator advertised in its <code>init</code>, and
  the root does not turn until the responder's first reply — that reply always steps. So the
  initiator's opening messages, however many it sends before an answer, sit on one chain.
  They have forward secrecy, because the message chain is one-way from the first message;
  what they do not have is <strong>post-compromise security</strong>, which cannot exist
  before the peer has contributed anything. A monologue nobody replies to never heals.</p>
  <h3>the tag decides, and nothing before it</h3>
  <p>HQC uses <strong>implicit rejection</strong>: decapsulating a forged or corrupt
  ciphertext returns a pseudo-random secret rather than an error. So a fabricated step — a
  random ratchet key and 14421 random bytes — reaches the root derivation and <em>succeeds</em>.
  While the receive path committed before checking the AEAD tag, that one frame replaced the
  root, adopted the sender's ratchet key and reset the receive chain; the tag then failed, and
  the session was saved anyway. The two sides could never converge again, and no re-handshake
  could rescue it, because a fresh <code>init</code> is refused as a replay by anyone who has
  already heard from you. Any accepted friend could send that frame.</p>
  <p>The KEM cannot tell you a step was forged. The tag can. So nothing is written to the
  session — not the root, not the adopted key, not even the removal of a cached skipped key —
  until the AEAD has opened the payload, and the decrypt is passed <em>into</em> the ratchet
  as the verifier rather than handed back to four call sites that each have to remember.</p>`,
)}

${sec(
  "cat crypto/wire.txt <em># the bytes two clients actually exchange</em>",
  `
  <h2>The wire format</h2>
  <p>The ratchet decides what a key is. The wire format decides what the two implementations
  agree they are looking at — and for a protocol written twice, once in Swift and once in
  TypeScript, that second question is where the bugs live.</p>
  <p><strong>There used to be two formats. There is one.</strong> v2 was JSON carrying
  base64, and it is deleted — nothing reads it, and a v2 frame is now refused like any other
  non-frame. The rest of this section is why, because the reasons are the reasons the
  current format looks the way it does.</p>
  <p>Base64 cost the 33% you would expect, which landed hardest on the frames that already
  hurt: roughly 24 kB of every 82 kB <code>init</code> was encoding rather than protocol. But
  size was never the strongest argument. The AAD has to agree byte-for-byte between the two
  implementations, and in v2 it was a <em>second</em> construction — a netstring of a fixed
  field order, hand-written on both sides, beside a JSON encoding produced by two different
  libraries.</p>
  <p>Running the two parsers against each other found four ways that drifts, none of which
  any test had caught:</p>
  <ul>
    <li><strong>Duplicate keys.</strong> RFC 8259 leaves the winner undefined. JavaScript's
    <code>JSON.parse</code> keeps the last value, Swift's <code>JSONDecoder</code> keeps the
    first — so one frame naming <code>sender</code> twice is two different frames to two
    peers.</li>
    <li><strong>Lone surrogates.</strong> <code>"&#92;ud83d"</code> with no pair is accepted by
    <code>JSON.parse</code> and produces a string no UTF-8 encoder can represent; the AAD is
    then built over substituted bytes rather than the ones on the wire. <code>JSONDecoder</code>
    refuses the document outright.</li>
    <li><strong>Graphemes counted where bytes were meant.</strong> Every length in the
    canonical header is now measured in UTF-8 bytes on both sides.</li>
    <li><strong>Wrong-typed optionals.</strong> A <code>msg</code> carrying
    <code>"ctOt": {}</code> passed validation and had the object stringified into the AAD.
    Every optional is type-checked now, whatever the frame kind.</li>
  </ul>
  <p>Both classes that survive on text are unreachable now — there is no text on the wire at
  all. And <code>n</code>, <code>pn</code> and <code>otId</code> are unsigned 32-bit, because
  the binary header has four bytes for them; v2 admitted any safe integer, so there were v2
  frames with no v3 expression, which made the version a lie rather than a spelling.</p>
  <p><strong>The second construction is gone entirely.</strong> The canonical header
  <em>is</em> the frame's own prefix, so the AAD is a byte range of the thing that arrived —
  there is nothing to keep in step. Two fields are bound that were not: the version, so a
  client cannot be flipped between formats without breaking the tag, and <code>to</code>, the
  recipient's client id. A v2 frame said who it was from and never who it was for, which is
  why a receiver had to fall back on checking the topic it arrived on; that check is
  cryptographic now instead of transport-level. It is kept anyway, as defence in depth — it
  is cheap, and it caught a real bug.</p>
  ${scroll(WIRE)}
  <h3>how a wire version actually changed</h3>
  <p>Worth keeping, because it is the shape of the job rather than a detail of one format.
  <strong>Every build read both versions, always — that was never a setting.</strong> Which
  one a build <em>emitted</em> was: a compile-time default, overridable per build on Apple and
  per deployment on the server. The asymmetry was the whole rollout plan. A peer on an older
  build drops a frame it cannot read <em>silently</em>, so acceptance had to ship a full
  release before emission moved anywhere.</p>
  <p>And the recipient binding bought nothing while v2 was still accepted — an attacker who
  wanted to avoid it simply sent v2, and both receivers took it. The protection arrived when
  v2 <em>acceptance</em> was dropped, which is a decision that needs evidence rather than a
  memory: each process counted the well-formed frames it had read of each version, and zero
  v2 was the condition. Without a number, "confirm there are no stragglers" is a feeling, and
  a transitional state with no trigger is how a transition becomes permanent.</p>
  <p>Both halves are done, so both flags and the tally are deleted. Dropping emission was
  recoverable; dropping acceptance was not, and that is why it was a separate step with a
  reading behind it.</p>
  <p class="note">the flip is announced rather than enforced: the server can push an advisory
  note to every client, and it blocks nothing. a hard gate during a maintenance window is the
  wrong instinct for a security reason — the window is exactly when a client most needs to
  reach the server, to receive the build that closes whatever the window is for.</p>`,
)}

${sec(
  "cat crypto/at-rest.txt <em># the copy on your device</em>",
  `
  <h2>Encryption at rest, on your device</h2>
  <p>Encrypting the wire is the easy half. The message history sitting on the device is
  encrypted too: each message body gets a fresh random AES key, and that key is wrapped to a
  <strong>P-256 key held in the Secure Enclave</strong>, created so that it can be used but
  never extracted.</p>
  <p>The asymmetry is deliberate. Sealing needs no user present, so a message that arrives
  while your phone is in your pocket can still be written down. <em>Reading</em> history
  needs biometrics. There is no symmetric fallback: a body that cannot be sealed is not
  stored at all.</p>
  <p>Your identity key sits in the Keychain bound to the current biometric enrolment, and is
  read only for sign-in and handshakes — never to read a message. Reads are batched behind a
  short unlock window that does not slide, so signing in costs one Face ID rather than one
  per contact, and a remote peer cannot hold the key resident by sending frames.</p>
  <p>Deleting a profile deletes its keypair, which makes that profile's stored messages
  permanently unopenable. That is the intended behaviour, not a side effect.</p>`,
)}

${sec(
  "cat server/what-it-sees",
  `
  <h2>What the server sees</h2>
  ${SERVER_TABLE}
  ${scroll(TOPOLOGY)}
  <p>Conversation topics — and the handshake topic beside each one — are random ids the
  server mints when a friendship is made: 64 hex characters from two random UUIDs, so 244
  random bits. Nothing about them follows from the two client ids or keys, and the server
  hands them only to the friendship's two members. They are also the access control. The
  broker's ACL is a static file, not a lookup: any signed-in client may publish to and read
  from <code>cv/</code> and <code>hs/</code> topics, by exact name only, since wildcard
  filters are refused. Knowing a conversation's id is therefore the permission to
  read its ciphertext and to write into it, which is why an id is never logged, never
  derived, and never shown to anyone but its two members — and why the threat model treats
  the ids as secrets.</p>`,
)}

${sec("cat threat-model/limits", LIMITS)}

${sec(
  "./support",
  `
  <h2>Support the project</h2>${DONATE_FORM}${donateNote()}
  <p class="note">or read the whole thing first —
  <a href="${CLIENT_REPO}">the app</a> and <a href="${SERVER_REPO}">the server</a>.</p>`,
)}
`,
);

/* ── legal pages ─────────────────────────────────────────────────────────────
 * Ported from the previous apps/web Worker, with three statements corrected
 * because they had stopped being true and this is a document the App Store
 * requires to be accurate:
 *   - it promised end-to-end encrypted photos and voice/video calls; those were
 *     cut from v0 when the transport moved to MQTT.
 *   - it described a 7-day server-side queue for undelivered messages; there is
 *     no such queue any more, only the broker's own persistent session.
 *   - it described iOS in-app subscriptions billed through Apple; StoreKit was
 *     removed from the app entirely and nothing is sold through Apple.
 *   - it described a subscription that unlocked contacts, an email hash held to
 *     identify subscribers, and retention "for billing and tax purposes". The
 *     paywall was replaced by donations: nothing is sold at all now, and no
 *     email address — hashed or otherwise — reaches the server.
 * The product name is still in flux (hqchat / HQChat); until that is settled
 * these pages bridge the two on first mention rather than silently renaming a
 * product inside its own terms of service.
 */

const privacyPage = shell(
  {
    title: "hqChat privacy policy",
    path: "privacy",
    desc:
      "What the hqchat server holds and what it does not: no message content except a " +
      "report you send, no phone number, no email address, no address book.",
  },
  `<div class="doc">
  <h1>privacy policy</h1>
  <p class="updated">last updated: ${LAST_UPDATED}</p>

  <p>hqchat (listed on the App Store as ${APP_STORE_NAME}) is an end-to-end encrypted messenger. This
  policy describes what the app and its servers do and do not collect. The guiding principle:
  it is built so that we <strong>cannot</strong> read your messages.</p>

  <h2>what we cannot see</h2>
  <p>Your messages are end-to-end encrypted on your device using an HQC-256 post-quantum key
  exchange and AES-256-GCM. The keys are generated on your device and never leave it. Our
  servers relay already-encrypted data between devices and are technically unable to decrypt
  it.</p>

  <h2>what we store</h2>
  <ul>
    <li><strong>Your username</strong> — the handle you choose, so others can find you.</li>
    <li><strong>Your public key</strong> — needed to route encrypted messages to you.</li>
    <li><strong>Friend connections</strong> — stored so we can deliver messages and presence.</li>
    <li><strong>Undelivered messages</strong> — if you are offline, the encrypted message is
        held in your session on our message broker, in memory, for when your device
        reconnects. We cannot read it, and it is not written to any database. The session
        holds at most 1000 messages and ends after two hours offline: past either limit,
        undelivered messages are dropped, oldest first, and never arrive.</li>
    <li><strong>Push token</strong> — if you enable notifications, so we can wake your device.
        Notification payloads contain no message content.</li>
    <li><strong>A message you report, if you report one</strong> — reporting uploads your
        own copy of that message so a human can read it (App Store Guideline 1.2 requires a
        way to report content, and a report with nothing to look at is a complaint). A
        report also records who filed it, who it is about, and which conversation it came
        from. It is <a href="/eula">deleted after 90 days</a>. We cannot verify an excerpt —
        it is the reporter's own copy and anyone could type anything — so it is read as what
        somebody handed in, not as proof of what was said.</li>
    <li><strong>If your account is banned</strong> — an operator, usually acting on a report, can end an
        account and refuse its key from then on. We keep that account's id and the username
        it had, so the key cannot sign back in and the ban can be found and lifted. The
        username itself is released: anyone may take it.</li>
    <li><strong>Who you have blocked</strong> — a row naming the two accounts, so a block
        holds across your devices and cannot be walked around by adding you again. Deleted
        with your account.</li>
    <li><strong>A daily count of active accounts</strong> — how many accounts signed in each
        day and how many were connected at once. We keep the numbers, not who: the list
        today's count is made from is deleted when the day ends.</li>
    <li><strong>The "people online" line on the front page</strong> — a number and nothing
        else: the highest count of connected accounts in the previous quarter hour, changed
        only every 15 minutes, so it does not move at the moment one person comes online.
        It is kept in memory, not stored.</li>
    <li><strong>A supporter name, if you type one</strong> — donations are optional and
        processed by Stripe. If you choose to put a name on the
        <a href="/supporters">supporters</a> page, that name is stored on its own: no email,
        no hash of one, no customer id, no amount, and nothing linking it to any account.
        A donation and an identity cannot be connected from our database by anyone,
        including us. If you type nothing, nothing is stored at all.</li>
  </ul>

  <h2>what we do not collect</h2>
  <ul>
    <li>No message content — we cannot decrypt it. Two exceptions, both your choice: a
        message <em>you</em> choose to report (see "what we store" above and the
        <a href="/eula">end-user licence agreement</a>), and what you write to
        <strong>@helper</strong>, an account we run (see "the helper and its AI replies"
        below). We would rather carry the asterisk than write a sentence that stops being
        true the first time somebody reports harassment.</li>
    <li>No address-book or contact uploads.</li>
    <li>No advertising identifiers, ad networks or third-party ad trackers.</li>
    <li>No behavioural or advertising analytics, and no profiling for marketing. The app
        sends crash reports only if you turn them on — see below.</li>
    <li>No selling or sharing of personal data, ever.</li>
  </ul>

  <h2>crash reports and diagnostics</h2>
  <p>We use <strong>Sentry</strong> (Functional Software, Inc.) for crash reporting, and in
  the app it is <strong>off unless you turn it on</strong> in Settings → send crash reports.
  Until you do, the app installs no crash reporter and sends nothing. When it is on, the app
  sends a report only after it crashes: the crash itself with its stack traces, the app and
  OS version and the device model, with usernames, ids and key-shaped strings removed on the
  device. It contains no hangs or memory warnings, no record of what you did before the
  crash, no usage sessions, no performance tracing, no record of network requests,
  no screenshots or screen recordings, and no user or installation identifier. Turning the
  setting off deletes any report not yet sent. On the server only, a
  report may include your username or public key when that is needed to reproduce a
  routing error.</p>
  <p>Your encrypted messages are <strong>never</strong> included and remain unreadable to us
  and to Sentry. This data is used solely to diagnose stability problems — never for
  advertising, never to build a profile — and is not sold or shared. Sentry processes it as
  our data processor under its own privacy terms.</p>

  <h2>server logs</h2>
  <p>Our servers log what they do (errors, sign-in attempts, connections) so we can keep the
  service running and defend it against abuse. Before a log line leaves the server, every IP
  address in it is replaced by a pseudonym made with a key that changes every day and is then
  deleted: it cannot be turned back into the address, and one day's pseudonyms cannot be
  matched with another's. These logs are stored by <strong>Better Stack</strong> in the
  United States, as our data processor under its own privacy terms. They never contain your messages, which
  we cannot read.</p>

  <h2>your private keys</h2>
  <p>Your identity's private key is stored in the device Keychain and Secure Enclave, protected
  by your device biometrics. It is never transmitted to us. If you delete the app or reset your
  data, the identity — and your ability to decrypt past messages on that device — is
  permanently lost. This is by design, and there is no recovery path.</p>

  <h2>deleting your account</h2>
  <p>You can permanently delete your account at any time from the app: <em>settings → delete
  account</em>. This removes your username, public key, friend connections, push token,
  queued messages and your blocks from our servers, and erases the data stored on your
  device. It cannot be undone.</p>
  <p><strong>One thing does not go, and we would rather explain it than leave it out.</strong>
  A report somebody filed <em>about</em> you survives your account deletion, until its own
  90 days are up. If it did not, deleting an account would be a way to erase the complaints
  against it — delete, re-register, start again — and a reporting mechanism that works like
  that is not one. What deletion does do to reports is remove <em>your</em> half: every
  report you filed stops naming you as the person who filed it. The message excerpt in it
  was one you chose to hand in about somebody else, so it stands, and it expires on its own
  clock either way.</p>

  <h2>data retention</h2>
  <p>Undelivered messages live only until delivery. Account data persists until you delete your
  account. <strong>Reports are deleted 90 days after they are filed</strong> — not when the
  account they name is deleted, and not when the reporter's is; the clock is the report's
  own and nothing lengthens or shortens it. Donation records are held by Stripe, not by us, and are retained by Stripe as
  required for payment and tax purposes.</p>

  <h2>children</h2>
  <p>hqchat is not directed to children under 13 (or the minimum age in your country) and we do
  not knowingly collect their data.</p>

  <h2>the helper and its AI replies</h2>
  <p>Every new account starts with one contact, <strong>@helper</strong>, an account we run.
  Like any contact, it decrypts the messages you send it, and only those.</p>
  <p>It can answer with AI, but only if you send it <code>/ai on</code>. From then on, the text
  you send in your chat with @helper is sent to <strong>Anthropic</strong> (Claude Haiku) to
  write the reply. Nothing else is: not your other chats, your contacts, your keys, or your
  username. The helper keeps the last few messages of that chat in memory to follow the
  conversation; they are never written to disk, <code>/forget</code> clears them, and
  <code>/ai off</code> stops AI replies and clears them too. The helper stores only which
  accounts turned AI on and how many replies each had today. Anthropic processes the text
  under its own commercial terms and privacy policy. AI replies can be wrong.</p>

  <h2>third parties</h2>
  <p>We use Apple (push notifications), Stripe (donations), Cloudflare (network and edge),
  Sentry (crash reporting), Better Stack (server logs) and, only if you turn on the helper's
  AI replies, Anthropic (AI replies). Each processes only the limited data described above under their own privacy
  terms.</p>

  <h2>changes</h2>
  <p>We may update this policy; material changes will be reflected by the date above.</p>

  <h2>contact</h2>
  <p>Questions about privacy: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>
</div>`,
);

const termsPage = shell(
  {
    title: "hqChat terms of service",
    path: "terms",
    desc:
      "The terms for using hqChat, the post-quantum encrypted messenger for iPhone and " +
      "iPad. Nothing is sold in the app; donations unlock no feature.",
  },
  `<div class="doc">
  <h1>terms of service</h1>
  <p class="updated">last updated: ${LAST_UPDATED}</p>

  <p>By using hqchat (listed on the App Store as ${APP_STORE_NAME}) you agree to these terms.</p>

  <h2>the service</h2>
  <p>hqchat provides end-to-end encrypted 1:1 messaging. You are responsible for your device,
  your identity keys, and the people you communicate with. Because messages are encrypted
  end-to-end and the keys exist only on your device, we cannot recover lost keys or message
  history — for anyone, under any circumstances.</p>

  <h2>reliability and diagnostics</h2>
  <p>To keep the service running and to fix problems, the app can send crash reports via
  Sentry if you turn them on, as described in our
  <a href="/privacy">privacy policy</a>. This never includes the content of your messages.</p>

  <h2>acceptable use</h2>
  <p>You agree not to use hqchat to break the law, harass others, distribute malware, or
  infringe others' rights. We may decline service to accounts that abuse the network.</p>
  <p>That clause used to have nothing behind it. It does now: the
  <a href="/eula">end-user licence agreement</a> sets out what is not allowed and what
  happens to accounts that do it, every message in the app can be reported, anyone can be
  blocked, and reports are acted on within 24 hours. Where that page and this one disagree
  about acceptable behaviour, that page governs.</p>

  <h2>donations</h2>
  <p>hqchat is free. Nothing is sold, here or in the app, on any platform: there is no
  subscription, no paid tier and no in-app purchase, and no feature depends on payment.
  Donations are entirely voluntary and are processed by <strong>Stripe</strong>.</p>
  <p>A donation <strong>purchases nothing</strong> — no product, no feature, no service, and
  no promise that any future feature will exist. It creates no entitlement and no refund
  obligation. We are not a registered charity and donations are <strong>not
  tax-deductible</strong>; hqchat is an independent project run by one person, and the money
  goes to that person's hosting bill.</p>
  <p>A recurring donation renews until cancelled. To cancel, use the billing-portal link in
  the emails Stripe sends you. If you would like a donation refunded, write to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> — we are not obliged to refund one
  and will not pretend otherwise, but we would rather return money than keep it from someone
  who regrets giving it.</p>
  <p>If you give a name at checkout it is published on the
  <a href="/supporters">supporters</a> page. That is the only thing a donation records on
  this server; write to the address above to have a name removed.</p>

  <h2>the helper's AI replies</h2>
  <p>If you turn on AI replies from <strong>@helper</strong> (<code>/ai on</code>), its answers
  are written by an AI model (Claude Haiku, by Anthropic). They can be wrong, they are not
  advice of any kind, and nothing that matters should rest on them. Do not send the helper
  anything you would not want sent to Anthropic; see the <a href="/privacy">privacy
  policy</a>.</p>

  <h2>no warranty</h2>
  <p>hqchat is provided "as is", without warranties of any kind. We do not guarantee
  uninterrupted or error-free service. The security properties described on this site are
  described accurately to the best of our knowledge, including their published limits, but
  they are not a warranty.</p>

  <h2>limitation of liability</h2>
  <p>To the maximum extent permitted by law, we are not liable for indirect or consequential
  damages arising from your use of the service.</p>

  <h2>contact</h2>
  <p><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
</div>`,
);

/* ── /eula ──────────────────────────────────────────────────────────────────
 * The end-user licence agreement, as its own page rather than a section of
 * /terms, for one practical reason: App Store Connect takes ONE custom-EULA URL,
 * a reviewer checking Guideline 1.2 opens exactly that URL, and /terms is mostly
 * about donations, refunds and warranty. A reviewer should not have to find the
 * four sentences that matter among them.
 *
 * ⚠️ Guideline 1.2 asks for four things TOGETHER, and each has to be a real
 * mechanism rather than a promise on this page: the agreement (this), a way to
 * report content (in-app, on any message), a way to block a person (in-app, from
 * contacts or from the report sheet), and a contact point that answers
 * (/support). A clause with nothing behind it is what this page replaced.
 *
 * ⚠️ The 24-hour commitment below has a procedure behind it:
 * docs/runbooks/moderation.md. If that stops being true, this sentence has to
 * change on the same day.
 */
const eulaPage = shell(
  {
    title: "hqChat end-user licence agreement",
    path: "eula",
    desc:
      "The hqChat licence agreement: the zero-tolerance policy for abusive content, how to " +
      "report a message, how to block a user, and the 24-hour rule.",
  },
  `<div class="doc">
  <h1>end-user licence agreement</h1>
  <p class="updated">last updated: ${LAST_UPDATED}</p>

  <p>This agreement covers your use of hqchat (listed on the App Store as ${APP_STORE_NAME}). You
  accept it in the app, before you create an identity. If you do not accept it, do not use
  the app. It sits alongside our <a href="/terms">terms of service</a> and
  <a href="/privacy">privacy policy</a>; where this page and /terms disagree about acceptable
  behaviour, this page governs.</p>

  <h2>no objectionable content, and no abusive users</h2>
  <p>There is <strong>zero tolerance</strong> for objectionable content or abusive behaviour.
  You agree not to use hqchat to send, request or solicit:</p>
  <ul>
    <li>sexual content involving minors, or any material that sexualises a child — reported
    to the authorities, always, without exception;</li>
    <li>harassment, stalking, threats of violence, or content intended to intimidate or
    humiliate a specific person;</li>
    <li>content that incites violence or hatred against a person or a group;</li>
    <li>spam, scams, phishing, or malware;</li>
    <li>anything that is illegal where you are, or that infringes someone else's rights.</li>
  </ul>
  <p>Accounts that do these things are removed from this server. That is not a warning
  system with steps; a single credible report of the first item ends an account
  immediately.</p>

  <h2>reporting</h2>
  <p>Every message in the app can be reported: press and hold it, choose <em>report</em>,
  say what happened. Reports are reviewed and acted on <strong>within 24 hours</strong>.</p>
  <p>Two things about a report are worth knowing before you send one, and the app says both
  on the screen where you send it:</p>
  <ul>
    <li><strong>It uploads that message's text to this server.</strong> Messages are
    end-to-end encrypted and this server cannot read them — a report is the one path that
    hands one over, and it happens because you chose to, not as a side effect.</li>
    <li><strong>A reported excerpt is not verifiable.</strong> It is the reporter's own copy
    of a message, and this server has no way to tell a genuine one from an invented one. It
    is read as what somebody handed in, not as proof of what was said. We would rather say
    that plainly than imply a check that does not exist.</li>
  </ul>
  <p>Reports are deleted 90 days after they are filed. Deleting your account does not delete
  reports filed <em>about</em> you — otherwise deleting an account would be a way to erase
  the complaints against it — but it does remove your name from reports you filed. See the
  <a href="/privacy">privacy policy</a>.</p>

  <h2>blocking</h2>
  <p>You can block anyone, from their contact row or from the report screen. Blocking ends
  the friendship, revokes their access to your conversation on the server, and cannot be
  walked around by adding you again. Your own copy of the conversation stays on your device,
  read-only, until you delete it. You can unblock later; that does not restore the
  friendship, and neither of you can message the other until one of you asks again.</p>

  <h2>what we can and cannot do about a report</h2>
  <p>We can remove an account from this server, revoke its access to conversations, and
  disconnect it. We cannot read your messages, so we act on what a reporter hands us and on
  what the server itself can see.</p>
  <p>And one honest limit: an identity here is derived from a key your device generates, so
  somebody who is removed can reinstall the app and arrive as a new person with a new
  identity. A ban cannot follow a human being across that on this architecture. What it does
  do is end the account that was reported, break its existing conversations, and require
  anyone who wants to reach you to be added by you again.</p>

  <h2>your account</h2>
  <p>You are responsible for your device and your identity keys. Keys exist only on your
  device and are never sent to us, so a lost key cannot be recovered by anyone, including
  us. You may delete your account from within the app at any time.</p>

  <h2>contact</h2>
  <p>Abuse reports, questions, and anything else: <a href="/support">support</a>, or
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. A person reads that address.</p>
</div>`,
);

const supportPage = shell(
  {
    title: "hqChat support",
    path: "support",
    desc:
      "Help with hqChat: how to reach a person, what happens to your identity if you " +
      "reinstall, how to delete your account, and how to stop a donation.",
  },
  `<div class="doc">
  <h1>support</h1>
  <p class="updated">happy to help.</p>

  <h2>contact</h2>
  <p>Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and we will get back to you.</p>

  <h2>common questions</h2>
  <p><strong>I reinstalled and lost my account.</strong> Your identity key lives only on your
  device and is not backed up to us, so reinstalling creates a fresh identity. This is
  intentional, and it is not recoverable.</p>
  <p><strong>Do I have to pay for anything?</strong> No. Every feature is free for everyone,
  there is no paid tier, and nothing is sold in the app or on this site. Donations are
  voluntary and unlock nothing.</p>
  <p><strong>How do I stop a recurring donation?</strong> Use the billing-portal link in the
  emails Stripe sends you. There is no account area on this site, deliberately.</p>
  <p><strong>Take my name off the supporters page.</strong> Email us and it goes.</p>
  <p><strong>How do I delete my account?</strong> In the app: <em>settings → delete account</em>.
  This permanently removes your data from our servers and your device.</p>

  <h2>the code</h2>
  <p>Both halves are published, so a question about what the app or the server does with
  something can be answered by reading it rather than by taking our word.</p>
  <p><a href="${CLIENT_REPO}">app source</a> — the iOS and macOS app.<br>
  <a href="${SERVER_REPO}">server source</a> — the services behind it, under AGPL-3.0.</p>
  <p>Security reports go to the address above rather than to a public issue.</p>

  <h2>privacy and terms</h2>
  <p><a href="/privacy">privacy policy</a> · <a href="/terms">terms of service</a></p>
</div>`,
);

/* ── /donate ─────────────────────────────────────────────────────────────────
 * The one page that asks for money, and the only one whose job is to explain
 * the project to somebody deciding whether to fund it.
 *
 * Three sections, in this order and for this reason: what it is (so the ask has
 * a subject), what it costs (so the ask has a number), then the ask. The
 * supporters list is NOT here — it needs the database, so it is served from the
 * origin at /supporters (services/server/src/server/donate.ts).
 */
const donatePage = shell(
  {
    title: "Donate to hqChat",
    path: "donate",
    desc:
      "hqchat is free for everyone and sells nothing. Here is the itemised hosting bill it " +
      "runs on, and an honest list of what a donation does not buy.",
  },
  `
${sec(
  "cat donate/what-this-is",
  `
  <h1>why hqchat asks for donations</h1>
  <p>hqchat is a post-quantum end-to-end encrypted messenger for iOS and macOS. I built it to
  find out whether I could — an entire messaging stack, from the KEM up: the handshake, the
  ratchet, the broker authorization, the infrastructure, the apps. It is a demonstration of
  what I can build, and it is also a real product that really works, which is the only kind of
  demonstration worth anything.</p>

  <div class="grid">
    <div class="card acc"><i></i>
      <span class="lbl">the part most projects would hedge</span>
      <p>This is <strong>not a hybrid</strong>. There is no X25519 underneath and no ML-KEM
      folded in beside it. Nearly every post-quantum deployment ships hybrid so that breaking
      the newer algorithm still leaves a classical one standing. hqchat has no such fallback:
      key agreement is HQC-256 and nothing else.</p>
      <p class="note">If HQC falls, the message layer falls. That is the bet, stated plainly,
      because a project that would not print its own worst sentence has not earned the rest of
      the page.</p>
    </div>
    <div class="card brk"><i></i>
      <span class="lbl">why it needs donations at all</span>
      <p>No ads. No trackers. No analytics. No contact uploads. No investors to eventually
      answer to. There is no data here to sell and no intention of acquiring any — which
      rules out every business model a messenger normally has.</p>
      <p class="note">That is the whole reason for this page. Anything else that could pay
      the bill would compromise the thing being paid for.</p>
    </div>
  </div>`,
)}

<hr>

${sec(
  "cat donate/what-it-costs",
  `
  <h2>What it costs to run</h2>
  <p>Roughly fixed, every month, whether five people use it or five thousand. Users cost
  capacity rather than money, which is why the product is free rather than metered — and why
  the honest ask is for help with a standing bill rather than a price per head.</p>
  <table class="costs">
    ${COSTS.map(([what, amount]) => `<tr><td>${what}</td><td>${amount}</td></tr>`).join("")}
  </table>
  <p class="note">${COSTS_TOTAL}. Approximate and rounded: an exact figure here would be stale
  within a billing cycle and worse for being wrong. It does not count the time, which is the
  largest cost and is not for sale.</p>`,
)}

<hr>

${sec(
  "cat donate/the-ask",
  `
  <h2>The ask</h2>
  <div class="grid">
    <div>
      ${DONATE_FORM}
      <p class="note">monthly at ${TIERS.map((t) => t.label.replace(" / month", "")).join(", ")},
      or ${ONE_TIME.label}. no account, no form here, nothing to fill in on this site —
      stripe takes it from the button onward.</p>
    </div>
    <div class="card warn"><i></i>
      <span class="lbl">what a donation is not</span>
      <ul>
        <li>it buys <strong>nothing</strong> — every feature is free for everyone, always</li>
        <li>it is <strong>not tax-deductible</strong>; this is not a registered charity</li>
        <li>there is no foundation — it goes to one person's hosting bill</li>
        <li>it promises no future feature, and no particular lifetime for the server</li>
      </ul>
      <p class="note">If you would rather have the software than fund it, take the software:
      the <a href="${CLIENT_REPO}">app</a> and the <a href="${SERVER_REPO}">server</a> are
      both published, and the server is AGPL-3.0. Run your own.</p>
    </div>
  </div>
  <p class="note">stripe asks for an optional name at checkout. leave it blank and nothing at
  all is recorded here; fill it in and it appears on the
  <a href="/supporters">supporters</a> page, stored on its own with nothing to join it to.</p>
  <h2>Get hqChat</h2>
  ${downloadBlock()}`,
)}
`,
);

/**
 * ── /robots.txt and /sitemap.xml ────────────────────────────────────────────
 * Served as plain text and XML, never the 404 page, which a crawler would
 * read as markup where a policy should be.
 *
 * ⚠️ robots.txt governs the whole host, not just this Worker, so the disallow
 * list names paths that fall through to the origin (/donate/checkout, the API).
 */
/**
 * Every indexable page, and the day what it says last changed. The sitemap
 * prints both, so a date here is a claim: change it when the page's content
 * changes, and only then.
 *
 * /supporters is NOT here, and must not be: it needs the database and is served
 * from the origin, so it is not this Worker's to list. /android is unlisted.
 */
const SITEMAP = [
  ["/", "2026-12-21"],
  ["/security", "2026-12-21"],
  ["/open-source", "2026-12-21"],
  ["/compare", "2026-12-21"],
  ["/faq", "2026-12-21"],
  ["/crypto", "2026-12-21"],
  ["/donate", "2026-12-21"],
  ["/support", "2026-12-21"],
  ["/privacy", "2026-12-19"],
  ["/terms", "2026-12-19"],
  ["/eula", "2026-12-19"],
];

const androidPage = shell(
  {
    title: "android preview",
    path: "android",
    desc: "An early build of hqchat for Android, for friends trying it before it reaches Google Play.",
    indexable: false,
  },
  `<div class="doc">
  <h1>android preview</h1>
  <p class="updated">an early build, for friends, before the app reaches Google Play.</p>

  <div class="card acc"><span class="lbl">get the apk</span>
    <p><a class="btn" href="${ANDROID_APK_URL}">download hqchat for android</a></p>
    <p class="note">Android ${ANDROID_MIN} or later. The <a href="${ANDROID_RELEASE_URL}">release page</a>
    lists the file's SHA-256 and the commit it was built from.</p></div>

  <h2>install it</h2>
  <p>Open this page on the phone and tap the download. When Android asks, let your browser
  install unknown apps (Settings → Apps → your browser → Install unknown apps), then open the
  downloaded file. Each new preview installs over the last one and keeps your profile.</p>

  <h2>before you start</h2>
  <p><strong>This is a preview.</strong> It talks to the same server and the same people as the
  iPhone app, and things may still break: tell us at
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>
  <p><strong>Moving to Google Play later.</strong> The Play version is signed differently, so
  it cannot install over this one: you will uninstall the preview first. Your identity key lives
  only on the phone, so uninstalling removes your profile and you start a new one.</p>
</div>`,
);

/**
 * One policy for every crawler, search engines and AI assistants alike: the
 * pages are public and meant to be read, quoted and cited. /llms.txt is the
 * same site summarised for a language model.
 */
const ROBOTS_TXT = `User-agent: *
Allow: /

# Not pages. /donate/checkout is POST-only and mints a Stripe session; the rest
# is the API on the same host. Crawling any of them costs someone money or
# produces a 405, and indexes nothing either way.
Disallow: /donate/checkout
Disallow: /donate/thanks
Disallow: /donate/cancelled
Disallow: /auth/
Disallow: /mqtt
Disallow: /stripe/
Disallow: /health

Sitemap: ${SITE_ORIGIN}/sitemap.xml
`;

/**
 * <loc> and <lastmod>, and nothing else: <changefreq> and <priority> are
 * ignored by every major crawler. <lastmod> is not ignored, which is why each
 * page carries its own date (SITEMAP) instead of one stamp for the whole site:
 * a sitemap that says every page changed whenever any page did is discounted
 * wholesale.
 */
const SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${SITEMAP.map(([path, day]) => `  <url><loc>${SITE_ORIGIN}${path}</loc><lastmod>${day}</lastmod></url>`).join("\n")}
</urlset>
`;

const notFoundPage = shell(
  {
    title: "404",
    path: "404",
    desc: "No such path on hqchat.",
    // No canonical and no og:url: this document has no address of its own, and
    // pointing one at /404 would invite a crawler to index the error page.
    indexable: false,
  },
  `${sec(
    "cat .",
    `
  <h1>404</h1>
  <p>no such path. <a href="/">back to hqchat</a>.</p>`,
  )}`,
);

/* ── announcements ───────────────────────────────────────────────────────── */

/**
 * One announcement at a time, written by the team for every user: shown as a
 * page at /announcement, and published at /announcement.json in the fixed
 * format the apps read (version 1):
 *
 *   { "version": 1, "announcement": { "id", "text", "publishedAt" } | null }
 *
 * `id` changes with every publish (the app shows each id once until dismissed),
 * `text` is plain text with line breaks (never HTML: the page escapes it, the
 * app draws it as text), `publishedAt` is ISO 8601 UTC.
 *
 * /announcement/edit publishes or clears it, behind a password. The Worker
 * holds only its PBKDF2 hash (the ANNOUNCE_PASSWORD_HASH secret, made by
 * apps/site/scripts/hash-password.mjs); without it, editing is off. Wrong
 * passwords are counted per address in the same KV namespace: past
 * ANNOUNCE_MAX_FAILURES in ANNOUNCE_LOCKOUT_S, that address is refused before
 * any hashing.
 */
const ANNOUNCE_KEY = "current";
const ANNOUNCE_MAX = 2000;
const ANNOUNCE_MAX_FAILURES = 5;
const ANNOUNCE_LOCKOUT_S = 15 * 60;
const ANNOUNCE_CACHE_S = 60;

const html = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The published announcement, or null; null too when the store is missing or unreadable. */
async function currentAnnouncement(env) {
  const raw = await env?.ANNOUNCEMENTS?.get(ANNOUNCE_KEY);
  if (!raw) return null;
  try {
    const a = JSON.parse(raw);
    return typeof a?.id === "string" && typeof a?.text === "string" && typeof a?.publishedAt === "string" ? a : null;
  } catch {
    return null;
  }
}

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/**
 * Whether `password` matches `stored` ("pbkdf2-sha256$<iterations>$<salt>$<hash>",
 * base64url). The derived bits are compared in full, without an early exit.
 */
async function passwordMatches(password, stored) {
  const parts = String(stored ?? "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 100_000) return false;
  const salt = fromB64url(parts[2]);
  const expected = fromB64url(parts[3]);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, expected.length * 8),
  );
  let diff = bits.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

const announcementBody = (a) =>
  a
    ? `<p class="updated">published ${html(a.publishedAt.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC"))}</p>
  <div class="announcement">${html(a.text).replace(/\n/g, "<br>")}</div>`
    : `<p class="updated">nothing to announce right now.</p>`;

async function announcementPage(env) {
  const a = await currentAnnouncement(env);
  return new Response(
    shell(
      {
        title: "announcement",
        path: "announcement",
        desc: "The hqChat team's current announcement to everyone who uses the app.",
        indexable: false,
      },
      `<div class="doc">
  <h1>announcement</h1>
  ${announcementBody(a)}
</div>`,
    ),
    {
      headers: {
        ...HEADERS,
        "content-type": "text/html; charset=utf-8",
        "cache-control": `public, max-age=${ANNOUNCE_CACHE_S}`,
      },
    },
  );
}

async function announcementFeed(env) {
  const a = await currentAnnouncement(env);
  const body = JSON.stringify({
    version: 1,
    announcement: a && { id: a.id, text: a.text, publishedAt: a.publishedAt },
  });
  return new Response(body, {
    headers: {
      ...HEADERS,
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${ANNOUNCE_CACHE_S}`,
    },
  });
}

function editPage(current, message, status = 200) {
  return new Response(
    shell(
      {
        title: "edit announcement",
        path: "announcement/edit",
        desc: "Publish or clear the hqChat announcement.",
        indexable: false,
      },
      `<div class="doc">
  <h1>edit announcement</h1>
  ${message ? `<p class="updated">${html(message)}</p>` : ""}
  <p>now published:</p>
  ${announcementBody(current)}
  <form method="post" action="/announcement/edit">
    <p><label>text, plain, up to ${ANNOUNCE_MAX} characters<br>
    <textarea name="text" rows="10" cols="60" maxlength="${ANNOUNCE_MAX}">${html(current?.text ?? "")}</textarea></label></p>
    <p><label>password<br><input type="password" name="password" autocomplete="current-password" required></label></p>
    <p><button type="submit" name="action" value="publish">publish</button>
    <button type="submit" name="action" value="clear">clear</button></p>
  </form>
</div>`,
    ),
    {
      status,
      headers: {
        ...HEADERS,
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // The site's no-referrer makes a browser send `Origin: null` on this
        // form's own POST; same-origin keeps the real origin on it.
        "referrer-policy": "same-origin",
      },
    },
  );
}

/**
 * Whether a POST comes from this site's own page. Browsers send
 * `Sec-Fetch-Site` whatever the referrer policy; without it, the `Origin` must
 * be this site's. A missing origin (a client that is not a browser) passes:
 * the password is what stops it.
 */
function fromThisSite(request) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(request.url).origin;
}

async function editAnnouncement(request, env) {
  const store = env?.ANNOUNCEMENTS;
  if (!store || !env?.ANNOUNCE_PASSWORD_HASH) return editPage(null, "editing is not set up on this deployment.", 503);
  const current = await currentAnnouncement(env);
  if (request.method === "GET") return editPage(current, "");
  if (request.method !== "POST") return editPage(current, "use the form.", 405);
  // The form is only ever posted from this page.
  if (!fromThisSite(request)) return editPage(current, "refused: another site sent this.", 403);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const failKey = `fail:${ip}`;
  const failures = Number((await store.get(failKey)) || 0);
  if (failures >= ANNOUNCE_MAX_FAILURES) return editPage(current, "too many wrong passwords; try again later.", 429);

  let form;
  try {
    form = await request.formData();
  } catch {
    return editPage(current, "the form could not be read.", 400);
  }
  if (!(await passwordMatches(String(form.get("password") ?? ""), env.ANNOUNCE_PASSWORD_HASH))) {
    await store.put(failKey, String(failures + 1), { expirationTtl: ANNOUNCE_LOCKOUT_S });
    return editPage(current, "wrong password.", 403);
  }
  await store.delete(failKey);

  const action = String(form.get("action") ?? "");
  if (action === "clear") {
    await store.delete(ANNOUNCE_KEY);
    return editPage(null, "cleared. the apps stop showing it within a few minutes.");
  }
  if (action !== "publish") return editPage(current, "choose publish or clear.", 400);
  const text = String(form.get("text") ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!text) return editPage(current, "nothing to publish; use clear to remove it.", 400);
  if (text.length > ANNOUNCE_MAX)
    return editPage(current, `that is ${text.length} characters; the most is ${ANNOUNCE_MAX}.`, 400);
  const publishedAt = new Date().toISOString();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${publishedAt}\n${text}`));
  const announcement = { id: b64url(digest).slice(0, 16), text, publishedAt };
  await store.put(ANNOUNCE_KEY, JSON.stringify(announcement));
  return editPage(announcement, "published. the apps show it within a few minutes.");
}

/* ── router ──────────────────────────────────────────────────────────────── */

/** The security headers every answer carries, whatever its content type. */
const HEADERS = {
  "content-security-policy": CSP,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

function respond(html, status = 200) {
  return new Response(html, {
    status,
    headers: { ...HEADERS, "content-type": "text/html; charset=utf-8" },
  });
}

/**
 * A page whose content is fixed until the next deploy: the same answer, but a
 * browser and the edge may keep it for five minutes. Short on purpose, so a
 * correction is live within minutes of shipping. The announcement pages and the
 * 404 go out through `respond` and are never cached.
 */
const PAGE_CACHE = "public, max-age=300";

function page(html) {
  const res = respond(html);
  res.headers.set("cache-control", PAGE_CACHE);
  return res;
}

/** An image held in this file as base64: the icons and the social card. */
function respondImage(base64, contentType) {
  return new Response(
    Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
    {
      status: 200,
      headers: { ...HEADERS, "content-type": contentType, "cache-control": "public, max-age=86400" },
    },
  );
}

/**
 * robots.txt and sitemap.xml. Same headers, different content type — and the
 * content type is the entire point: `nosniff` plus `text/html` on a sitemap
 * would get it parsed as markup and thrown away.
 */
function respondText(body, contentType) {
  return new Response(body, {
    status: 200,
    headers: { ...HEADERS, "content-type": `${contentType}; charset=utf-8` },
  });
}

/**
 * The move to hqchat.app, as one answer.
 *
 * 301 rather than 302, because a 302 asks a search engine to keep indexing the
 * OLD url — which is the entire thing this is trying to stop. A permanent
 * redirect is what forwards the links the old host has accumulated.
 *
 * `cache-control` is the other half, and it is there for safety rather than for
 * crawlers. A 301 with no freshness information is cached by browsers until the
 * profile is wiped, so a redirect published by mistake follows a visitor around
 * for months with no way to reach them. An hour bounds that. Search engines key
 * off the STATUS, not the cache header, so this costs nothing in the thing the
 * redirect exists for.
 *
 * The query string is carried across. The site takes no parameters, but
 * campaign tags arrive on links other people wrote, and dropping them turns
 * somebody's attribution into direct traffic.
 */
function redirectToCanonical(url) {
  return new Response(null, {
    status: 301,
    headers: {
      ...HEADERS,
      location: `${SITE_ORIGIN}${url.pathname}${url.search}`,
      "cache-control": "public, max-age=3600",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Before anything is routed: one host serves this site, and the others say
    // so. Safe to do blindly because the edge only ever hands this Worker a
    // marketing path — see the note on CANONICAL_HOST.
    if (url.hostname !== CANONICAL_HOST && !isDevHost(url.hostname)) {
      return redirectToCanonical(url);
    }

    switch (url.pathname) {
      case "/":
        return page(homePage.replace(ONLINE_SLOT, onlineLine(await onlineNow(env))));
      case "/security":
        return page(securityPage);
      case "/open-source":
        return page(openSourcePage);
      case "/compare":
        return page(comparePage);
      case "/faq":
        return page(faqPage);
      case "/crypto":
        return page(cryptoPage);
      case "/donate":
        return page(donatePage);
      case "/privacy":
        return page(privacyPage);
      case "/terms":
        return page(termsPage);
      case "/eula":
        return page(eulaPage);
      case "/support":
        return page(supportPage);
      case "/android":
        return page(androidPage);
      case "/robots.txt":
        return respondText(ROBOTS_TXT, "text/plain");
      case "/sitemap.xml":
        return respondText(SITEMAP_XML, "application/xml");
      case "/llms.txt":
        return respondText(LLMS_TXT, "text/plain");
      case "/favicon.svg":
        return respondText(FAVICON_SVG, "image/svg+xml");
      case "/apple-touch-icon.png":
        return respondImage(TOUCH_ICON_PNG, "image/png");
      case "/og.png":
        return respondImage(OG_PNG, "image/png");
      case "/announcement":
        return announcementPage(env);
      case "/announcement.json":
        return announcementFeed(env);
      case "/announcement/edit":
        return editAnnouncement(request, env);
      default:
        return respond(notFoundPage, 404);
    }
  },
};

/* ── images ──────────────────────────────────────────────────────────────────
 * The site's three images, held here because the Worker is one file with no
 * asset store. FAVICON_SVG is the app icon. The two PNGs are generated, not
 * drawn by hand: TOUCH_ICON_PNG is that icon at 180×180, and OG_PNG is the
 * 1200×630 social card, a render of the home page's hero. Regenerate OG_PNG
 * when the headline changes, so a shared link shows what the page says.
 */
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><defs><radialGradient id="a" cx=".3" cy=".28" r=".6"><stop stop-color="#16c46e" stop-opacity=".35"/><stop offset="1" stop-color="#16c46e" stop-opacity="0"/></radialGradient><radialGradient id="b" cx=".72" cy=".72" r=".6"><stop stop-color="#7b2ff7" stop-opacity=".4"/><stop offset="1" stop-color="#7b2ff7" stop-opacity="0"/></radialGradient><radialGradient id="c" cx=".4" cy=".38" r=".65"><stop stop-color="#f2fff8"/><stop offset=".45" stop-color="#5fe39f"/><stop offset="1" stop-color="#16c46e"/></radialGradient><radialGradient id="d" cx=".4" cy=".38" r=".65"><stop stop-color="#f7f0ff"/><stop offset=".45" stop-color="#a06bfa"/><stop offset="1" stop-color="#7b2ff7"/></radialGradient><linearGradient id="e" x2="0" y2="1"><stop stop-color="#fff" stop-opacity=".07"/><stop offset="1" stop-color="#fff" stop-opacity=".02"/></linearGradient><filter id="f" x="-.5" y="-.5" width="2" height="2"><feGaussianBlur stdDeviation="28"/></filter></defs><rect width="1024" height="1024" fill="#070809"/><rect width="1024" height="1024" fill="url(#a)"/><rect width="1024" height="1024" fill="url(#b)"/><path d="M341 0V1024M682 0V1024M0 341H1024M0 682H1024" stroke="#fff" stroke-opacity=".05" stroke-width="2"/><g fill="url(#e)" stroke="#fff" stroke-opacity=".08" stroke-width="2"><rect x="222" y="222" width="164" height="164" rx="14"/><rect x="430" y="222" width="164" height="164" rx="14"/><rect x="222" y="430" width="164" height="164" rx="14"/><rect x="430" y="430" width="164" height="164" rx="14"/><rect x="638" y="430" width="164" height="164" rx="14"/><rect x="430" y="638" width="164" height="164" rx="14"/><rect x="638" y="638" width="164" height="164" rx="14"/></g><rect x="638" y="222" width="164" height="164" rx="14" fill="#16c46e" opacity=".8" filter="url(#f)"/><rect x="638" y="222" width="164" height="164" rx="14" fill="url(#c)"/><rect x="222" y="638" width="164" height="164" rx="14" fill="#7b2ff7" opacity=".8" filter="url(#f)"/><rect x="222" y="638" width="164" height="164" rx="14" fill="url(#d)"/></svg>`;

const TOUCH_ICON_PNG =
  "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";

const OG_PNG =
  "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";
