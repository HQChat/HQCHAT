/**
 * frncaa — the marketing site, served at frncaa.com.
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
 * One Cloudflare Worker, no build step, no external assets. Styles are inlined
 * because the CSP is `default-src 'none'`, and nothing is fetched from another
 * host: a page whose entire argument is "we took the careful option" does not
 * call a font service. One script runs, on the front page only: /live.js
 * (LIVE_JS below), which draws and requests nothing. Every other <script>
 * element is a
 * `type="application/ld+json"` DATA BLOCK: the HTML parser hands them to
 * nobody, they are never executed, and CSP does not gate them. They exist
 * because structured data is the only machine-readable way to tell a search
 * engine that the thing being described is a free app with a store listing and
 * a public repository. The images (the icon, the touch icon, the social card,
 * three screens of the app) and the two fonts are served by this Worker from
 * its own source, which is why `img-src` and `font-src` admit 'self' and
 * nothing else.
 *
 * Both halves of the product are public — the app and the server, in one
 * repository — and a good deal of the copy below
 * turns on that. Their URLs and the asymmetry in their licensing live in one
 * place; see CLIENT_REPO / SERVER_REPO.
 *
 * Routes (each an EXACT Terraform route — see infra/terraform/cloudflare.tf):
 *   /             the site: what Frncaa is, what the app does, the promises
 *   /security     how a message is protected, what the server sees, the limits
 *   /open-source  the repository, the licences, building and self-hosting
 *   /compare      Frncaa beside the messengers people already use
 *   /faq          questions and answers, with FAQPage structured data
 *   /crypto       forwards to /security#protocol, where the protocol write-up lives
 *   /donate       what it costs, and the ask
 *   /download     forwards to the store for the visitor's device
 *   /privacy      privacy policy   (App Store requires a public privacy URL)
 *   /terms        terms of service
 *   /eula         the custom EULA given to App Store Connect
 *   /legal        the legal notice: who publishes the site, and who hosts it
 *   /law-enforcement  what an authority can ask for, and how
 *   /support      support + contact (App Store requires a support URL)
 *   /report-abuse a form that emails a report of an account (noindex)
 *   /android      the Android preview for friends (noindex, unlisted)
 *   /robots.txt   crawl policy for the WHOLE host, API paths included
 *   /sitemap.xml  the HTML routes above, and nothing the origin serves
 *   /llms.txt     the site summarised for a language model
 *   /favicon.svg, /apple-touch-icon.png, /og.png   the icon and the social card
 *   /fonts/inter.woff2, /fonts/mono.woff2          the two typefaces
 *   /live.js                                       the front page's drawing script
 *   /shots/{chats,conversation,contact}.webp       the app's screens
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
 * frncaa.com is the site's address. Everything that states an address — the
 * canonical, og:url, every <loc> in the sitemap, the Sitemap: line in
 * robots.txt — says so, absolutely: a relative canonical is valid HTML that
 * silently does nothing, which is the worst combination a tag can have.
 *
 * frncaa.com holds nothing but this site, so the edge hands this Worker every
 * address on it (cloudflare.siteZones in infra/terraform/cloudflare.tf).
 *
 * ⚠️ THE OTHER HOSTS. This Worker is also routed on www.frncaa.com, on
 * frnca.com, and on hqchat.app, the site's address until December 2026. A
 * request arriving on any of them is answered with a 301 here, not with the
 * page — two hosts serving the same markup is the duplicate-content problem a
 * canonical tag only half-solves.
 *
 * On hqchat.app that redirect is safe ONLY because the edge routes this Worker
 * to EXACT marketing paths there (worker_paths). hqchat.app is still the apps'
 * server: its API — /auth, /mqtt, /donate/checkout, /stripe/webhook, /health —
 * never reaches this code and must never be routed to it, or the redirect
 * would start answering API calls with a 301 to a host that has no API on it.
 * Widening those routes to "/*" is the way to cause that, which is why
 * infra/terraform refuses a whole-host route in the server's zone.
 */
const CANONICAL_HOST = "frncaa.com";
const SITE_ORIGIN = `https://${CANONICAL_HOST}`;

/* ── The server, which is no longer this site's host ───────────────────────
 * The apps' server stays at hqchat.app: released apps name it and cannot be
 * told otherwise. Three things a visitor meets belong to it, because they need
 * the database or Stripe's secret: the supporters list, the checkout the
 * donate buttons post to, and the two pages Stripe returns to. This site links
 * to them there, and sends there anyone who asks it for one.
 *
 * The site's mail keeps that domain too. It is where the mailboxes are and
 * where the sending domain is verified; moving the site moved neither.
 */
const SERVER_ORIGIN = "https://hqchat.app";
const SUPPORTERS_URL = `${SERVER_ORIGIN}/supporters`;
const CHECKOUT_URL = `${SERVER_ORIGIN}/donate/checkout`;
const SERVER_PAGES = ["/supporters", "/donate/thanks", "/donate/cancelled"];
/**
 * What the server's pages are drawn with: this site's typefaces and icon,
 * asked for on the server's host under a policy that takes fonts and images
 * from that host alone (services/server/src/server/donate.ts). A redirect to
 * this site would be refused by that policy, so these few files are served on
 * the server's host as well. None is a document, so none is a second copy of
 * a page. test/site.test.mjs reads donate.ts and holds this list to it.
 */
const SERVER_HOST = new URL(SERVER_ORIGIN).hostname;
const SERVER_PAGE_FILES = new Set(["/fonts/inter.woff2", "/fonts/mono.woff2", "/favicon.ico", "/apple-touch-icon.png"]);
const MAIL_HOST = "hqchat.app";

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
 * Shipped 2026-09-16 as "hqChat". The product was renamed Frncaa (said
 * "Franca") on 2026-12-29, and a store record changes only with a new version
 * in App Store Connect, so APP_STORE_NAME is still the old name: the legal
 * pages bridge the two in as many words. Set it to "Frncaa" the day the listing
 * changes. Where the product speaks for itself, in the prompt and the footer,
 * it is lowercase "frncaa".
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
// What the product was called until 2026-12-29. People still search for it, and the address still says it.
const FORMER_NAME = "hqChat";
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
/** Who publishes this site and runs the service: the legal notice, the terms and the privacy policy name them. */
const PUBLISHER = "Martin Rougeron";
/** Where an authority sends a request (/law-enforcement). */
const LEGAL_EMAIL = "legal@hqchat.app";
/** Where a request about one's own data goes (/privacy). */
const PRIVACY_EMAIL = "privacy@hqchat.app";

/**
 * The report form's address on this site. Not /report: that path is the API
 * the apps post their own reports to, and the edge never hands it to this
 * Worker. See the /report-abuse section.
 */
const REPORT_PATH = "/report-abuse";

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
/** The author's own profile: the account the repository's commits are signed off by. */
const AUTHOR_URL = "https://github.com/MartinRougeron2";
const ANDROID_APK_URL = `${ORG_URL}/releases/download/${ANDROID_PREVIEW_TAG}/${ANDROID_PREVIEW_APK}`;
const ANDROID_RELEASE_URL = `${ORG_URL}/releases/tag/${ANDROID_PREVIEW_TAG}`;
const CLIENT_REPO = `${ORG_URL}/tree/main/apps/apple`;
const SERVER_REPO = `${ORG_URL}/tree/main/services/server`;
const LAST_UPDATED = "December 19, 2026";
/** The privacy policy changes on its own: it is the page that lists what is collected. */
const PRIVACY_UPDATED = "December 26, 2026";
/** The terms, the legal notice and the page for authorities: who runs the service and under which law. */
const LEGAL_UPDATED = "December 26, 2026";

/**
 * The social card: what a link to the site looks like when it is shared. The
 * address is absolute because a relative og:image is ignored. The bytes are
 * OG_PNG, at the end of this file.
 */
const OG_IMAGE_URL = `${SITE_ORIGIN}/og.png`;
const OG_IMAGE_ALT = "Frncaa: the open-source messenger with post-quantum encryption and no phone number";

/* ── What it costs to run ──────────────────────────────────────────────────
 * Published because the whole argument of this site is that it takes the
 * careful option and says so. A donation page that will not say what the money
 * is for is asking to be trusted about the one thing it could simply show.
 *
 * Figures are monthly and approximate, in USD, and deliberately rounded rather
 * than precise — an exact number here would go stale within a billing cycle and
 * be worse for being wrong. Update them when the bill changes.
 */
/* The providers' own marks, from Simple Icons 16.41.0 (CC0). Each is its owner's trademark, shown
 * small and in one colour to say whose service a line pays for, or where a link leads. */
const MARKS = {
  digitalocean:
    "M12.04 0C5.408-.02.005 5.37.005 11.992h4.638c0-4.923 4.882-8.731 10.064-6.855a6.95 6.95 0 014.147 4.148c1.889 5.177-1.924 10.055-6.84 10.064v-4.61H7.391v4.623h4.61V24c7.86 0 13.967-7.588 11.397-15.83-1.115-3.59-3.985-6.446-7.575-7.575A12.8 12.8 0 0012.039 0zM7.39 19.362H3.828v3.564H7.39zm-3.563 0v-2.978H.85v2.978z",
  cloudflare:
    "M16.5088 16.8447c.1475-.5068.0908-.9707-.1553-1.3154-.2246-.3164-.6045-.499-1.0615-.5205l-8.6592-.1123a.1559.1559 0 0 1-.1333-.0713c-.0283-.042-.0351-.0986-.021-.1553.0278-.084.1123-.1484.2036-.1562l8.7359-.1123c1.0351-.0489 2.1601-.8868 2.5537-1.9136l.499-1.3013c.0215-.0561.0293-.1128.0147-.168-.5625-2.5463-2.835-4.4453-5.5499-4.4453-2.5039 0-4.6284 1.6177-5.3876 3.8614-.4927-.3658-1.1187-.5625-1.794-.499-1.2026.119-2.1665 1.083-2.2861 2.2856-.0283.31-.0069.6128.0635.894C1.5683 13.171 0 14.7754 0 16.752c0 .1748.0142.3515.0352.5273.0141.083.0844.1475.1689.1475h15.9814c.0909 0 .1758-.0645.2032-.1553l.12-.4268zm2.7568-5.5634c-.0771 0-.1611 0-.2383.0112-.0566 0-.1054.0415-.127.0976l-.3378 1.1744c-.1475.5068-.0918.9707.1543 1.3164.2256.3164.6055.498 1.0625.5195l1.8437.1133c.0557 0 .1055.0263.1329.0703.0283.043.0351.1074.0214.1562-.0283.084-.1132.1485-.204.1553l-1.921.1123c-1.041.0488-2.1582.8867-2.5527 1.914l-.1406.3585c-.0283.0713.0215.1416.0986.1416h6.5977c.0771 0 .1474-.0489.169-.126.1122-.4082.1757-.837.1757-1.2803 0-2.6025-2.125-4.727-4.7344-4.727",
  apple:
    "M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701",
  sentry:
    "M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z",
  android:
    "M18.4395 5.5586c-.675 1.1664-1.352 2.3318-2.0274 3.498-.0366-.0155-.0742-.0286-.1113-.043-1.8249-.6957-3.484-.8-4.42-.787-1.8551.0185-3.3544.4643-4.2597.8203-.084-.1494-1.7526-3.021-2.0215-3.4864a1.1451 1.1451 0 0 0-.1406-.1914c-.3312-.364-.9054-.4859-1.379-.203-.475.282-.7136.9361-.3886 1.5019 1.9466 3.3696-.0966-.2158 1.9473 3.3593.0172.031-.4946.2642-1.3926 1.0177C2.8987 12.176.452 14.772 0 18.9902h24c-.119-1.1108-.3686-2.099-.7461-3.0683-.7438-1.9118-1.8435-3.2928-2.7402-4.1836a12.1048 12.1048 0 0 0-2.1309-1.6875c.6594-1.122 1.312-2.2559 1.9649-3.3848.2077-.3615.1886-.7956-.0079-1.1191a1.1001 1.1001 0 0 0-.8515-.5332c-.5225-.0536-.9392.3128-1.0488.5449zm-.0391 8.461c.3944.5926.324 1.3306-.1563 1.6503-.4799.3197-1.188.0985-1.582-.4941-.3944-.5927-.324-1.3307.1563-1.6504.4727-.315 1.1812-.1086 1.582.4941zM7.207 13.5273c.4803.3197.5506 1.0577.1563 1.6504-.394.5926-1.1038.8138-1.584.4941-.48-.3197-.5503-1.0577-.1563-1.6504.4008-.6021 1.1087-.8106 1.584-.4941z",
  github:
    "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
};
const brand = (name) => `<svg class="brand" viewBox="0 0 24 24" aria-hidden="true"><path d="${MARKS[name]}"/></svg>`;

const COSTS = [
  {
    zone: "DigitalOcean",
    does: "the servers",
    mark: "digitalocean",
    items: [
      { icon: "server", what: "production", note: "droplet, London", usd: 18 },
      { icon: "server", what: "pre-prod", note: "droplet", usd: 18 },
      { icon: "db", what: "Postgres", note: "managed, single node", usd: 15 },
    ],
  },
  {
    zone: "Cloudflare",
    does: "the edge",
    mark: "cloudflare",
    items: [
      { icon: "globe", what: "DNS", note: "the address book", usd: 0 },
      { icon: "bolt", what: "Worker", note: "serves this page", usd: 0 },
      { icon: "bucket", what: "R2", note: "object storage", usd: 0 },
    ],
  },
  {
    zone: "Apple",
    does: "the apps",
    mark: "apple",
    items: [{ icon: "app", what: "Developer Program", note: "$99 a year", usd: 8 }],
  },
  {
    zone: "Domain",
    does: "the name",
    items: [{ icon: "window", what: "hqchat.app", note: "registration", usd: 1 }],
  },
  {
    zone: "Sentry",
    does: "the alarms",
    mark: "sentry",
    items: [{ icon: "pulse", what: "crash reports", note: "reporting", usd: 0 }],
  },
];
const zoneCost = (zone) => zone.items.reduce((sum, item) => sum + item.usd, 0);
const COSTS_SUM = COSTS.reduce((sum, zone) => sum + zoneCost(zone), 0);
const COSTS_TOTAL = `about $${COSTS_SUM} a month`;

/* The bill, drawn: one perimeter per provider, one tile per server or service, its monthly cost on top. */
const COST_ICONS = {
  server:
    '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/>' +
    '<path class="led" d="M7 7.5h.01M7 16.5h.01"/><path d="M12 7.5h5M12 16.5h5"/>',
  db:
    '<ellipse cx="12" cy="6" rx="8" ry="3"/>' +
    '<path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  app: '<rect x="6" y="2.5" width="12" height="19" rx="3"/><rect x="9.5" y="6.5" width="5" height="5" rx="1.3"/><path d="M10.5 18h3"/>',
  window:
    '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 9.5h18"/><path class="led" d="M6.5 7.3h.01"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3.2 3 3.2 15 0 18M12 3c-3.2 3-3.2 15 0 18"/>',
  bolt: '<path d="M13 2.5L5 13.5h6l-1 8 8-11h-6z"/>',
  bucket: '<path d="M4 7l2 13h12l2-13"/><ellipse cx="12" cy="7" rx="8" ry="2.6"/>',
  pulse: '<path d="M3 12h4l2.5-6 4 12 2.5-6H21"/>',
};
const costTag = (usd, cls = "tag") => `<span class="${cls}${usd ? "" : " zero"}">$${usd}</span>`;
const COST_MAP = `<div class="bill">${COSTS.map(
  (zone) => `
  <div class="zone" style="--n:${zone.items.length}">
    <p class="zname">${zone.mark ? brand(zone.mark) : ""}<b>${zone.zone}</b></p>
    <ul>${zone.items
      .map(
        (item) =>
          `<li>${costTag(item.usd)}<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${COST_ICONS[item.icon]}</svg>` +
          `<b>${item.what}</b><small>${item.note}</small></li>`,
      )
      .join("")}</ul>
    <p class="zsum"><span>${zone.does}</span>${zone.items.length > 1 ? costTag(zoneCost(zone), "sub") : ""}</p>
  </div>`,
).join("")}
</div>
<div class="meter" role="img" aria-label="${COSTS_TOTAL}: ${COSTS.filter(zoneCost)
  .map((zone) => `${zone.zone} $${zoneCost(zone)}`)
  .join(", ")}">${COSTS.filter(zoneCost)
  .map(
    (zone) =>
      `<i style="flex:${zoneCost(zone)}">${zoneCost(zone) * 4 >= COSTS_SUM ? `${zone.zone} $${zoneCost(zone)}` : ""}</i>`,
  )
  .join("")}</div>`;

/**
 * Where Stripe Checkout lives, and why this constant exists on a page that
 * never fetches it.
 *
 * The donate buttons POST to the server's /donate/checkout (CHECKOUT_URL),
 * which answers 302 → checkout.stripe.com. `form-action` must name the server
 * for the POST to leave at all. It is also enforced ACROSS THAT REDIRECT, and it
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
  // One script, /live.js, from this host.
  "script-src 'self'",
  // This host and no other, for one reader: Lighthouse and PageSpeed Insights
  // fetch /robots.txt from inside the page, and with no connect-src they report
  // the file as missing and mark the page down. /live.js still requests
  // nothing; test/live.test.mjs reads its source to hold it to that.
  "connect-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  `form-action 'self' ${SERVER_ORIGIN} ${CHECKOUT_ORIGIN}`,
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

/* ── The visual system ───────────────────────────────────────────────────────
 * Colours are the apps' design tokens (apps/apple/HQChat/Helpers/Design/
 * Tokens.swift, documented in docs/product/design-system.md). The composition
 * is the App Store artwork's: the icon and the two-weight wordmark, a near-black
 * ground with a green glow top left and a violet one bottom right over a faint
 * grid, lowercase headlines in a heavy sans with one phrase in green or violet,
 * and the app's real screens in phone frames.
 *
 * The glow and the grid sit behind the top of each page and behind the closing
 * section only. Everything a visitor reads sits on a flat fill.
 *
 * Two typefaces, both served by this Worker (see FONTS): Inter for prose and
 * headlines, JetBrains Mono for the prompt, controls, labels and code. The apps
 * use the system's SF Pro and SF Mono, which a browser cannot be handed; these
 * are the open faces closest to them, and they look the same on every device.
 */

const CSS = `
@font-face{font-family:"Inter"; src:url(/fonts/inter.woff2) format("woff2");
  font-weight:100 900; font-style:normal; font-display:swap}
@font-face{font-family:"JetBrains Mono"; src:url(/fonts/mono.woff2) format("woff2");
  font-weight:100 800; font-style:normal; font-display:swap}
:root{
  --amber:#ffc24d; --sky:#63c8ff; --rose:#ff8095;
  --r-s:3px; --r-m:4px; --r-l:6px;
  --bg:#08090c; --screen:#070809; --panel:#0b0c10;
  --surface:#12131a; --surface-border:rgba(255,255,255,.10);
  --control:#22242d; --control-border:rgba(255,255,255,.34); --control-off:#16171d;
  --green:#16c46e; --green-bright:#1bd676; --green-deep:#0f7d49; --green-pale:#7fe6b0;
  --purple:#7b2ff7; --purple-light:#a06bff; --purple-pale:#c4a4ff;
  --warning:#ffb23b; --danger:#ff5a3c; --danger-light:#ff8a72;
  --text-primary:#eef0f3; --text-body:#c3c6cf; --text-second:#a9abb6; --text-faint:#9092a0;
  --text-on-card:#c9ccd4; --text-off:#8a8c96; --on-green:#06140c;
  --hairline:rgba(255,255,255,.08); --fill-soft:rgba(255,255,255,.04);
  --mono:"JetBrains Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace;
  --ui:"Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  --page:1160px; --gut:28px;
}
*{box-sizing:border-box}

/* The app has one appearance: no prefers-color-scheme block, and an explicit
   ground so nothing shows through from the host. */
html{background:var(--bg); -webkit-text-size-adjust:100%; scroll-behavior:smooth}
body{
  margin:0; position:relative; background:var(--bg); color:var(--text-body);
  font-family:var(--ui); font-size:17px; line-height:1.65; min-height:100vh;
  -webkit-font-smoothing:antialiased; text-rendering:optimizeLegibility; overflow-x:hidden;
}
/* The artwork's ground, behind the top of the page: two glows over a faint
   grid, fading out before the first section that is only text. */
body::before{
  content:""; position:absolute; z-index:0; top:0; left:0; right:0; height:760px; pointer-events:none;
  background:
    radial-gradient(ellipse 52% 70% at 6% 0%, rgba(22,196,110,.22), transparent 62%),
    radial-gradient(ellipse 50% 80% at 100% 62%, rgba(123,47,247,.24), transparent 64%),
    linear-gradient(rgba(255,255,255,.028) 1px, transparent 1px) 0 0 / 64px 64px,
    linear-gradient(90deg, rgba(255,255,255,.028) 1px, transparent 1px) 0 0 / 64px 64px;
  -webkit-mask-image:linear-gradient(#000 55%, transparent);
  mask-image:linear-gradient(#000 55%, transparent);
}
body.home::before{height:1040px}
body > *{position:relative; z-index:1}
@keyframes blink{50%{opacity:0}}
@media (prefers-reduced-motion:reduce){
  html{scroll-behavior:auto}
  .cursor,.online i,.pv *,.pkt,.led,.kc{animation:none}
  *{transition:none !important}
}

.wrap{max-width:var(--page); margin:0 auto; padding:0 var(--gut)}
.skip{position:absolute; left:-9999px}
.skip:focus{left:16px; top:8px; z-index:3; background:var(--screen); padding:8px 12px}

/* ── the header: the icon and the wordmark, then the pages ──────────────── */
.bar{max-width:var(--page); margin:0 auto; padding:18px var(--gut); display:flex;
  align-items:center; gap:10px 28px; flex-wrap:wrap}
.logo{display:flex; align-items:center; gap:12px; text-decoration:none; color:#fff}
.logo img{width:38px; height:38px; border-radius:22.5%; border:1px solid rgba(255,255,255,.16);
  box-shadow:0 0 28px rgba(123,47,247,.45)}
.word{font-size:25px; font-weight:400; letter-spacing:-.025em; line-height:1; color:#fff}
.word b{font-weight:700; color:#fff}
.bar nav{margin-left:auto; display:flex; align-items:center; flex-wrap:wrap; gap:0 4px}
.bar nav a{color:var(--text-second); text-decoration:none; font-size:15px; font-weight:500;
  padding:11px 11px}
.bar nav a:hover{color:#fff}
.bar nav a[aria-current]{color:var(--green-bright)}
.bar nav a.cap{color:var(--text-primary); min-height:40px; padding:0 14px; margin-left:10px;
  font-size:14px}

/* ── type ───────────────────────────────────────────────────────────────── */
/* A bare URL in mono will push a 320px viewport sideways. 'anywhere' is the
   only value that also shrinks min-content, which is what a grid track
   measures, so links get it and prose does not. */
a{color:var(--green-bright); overflow-wrap:anywhere; text-underline-offset:3px;
  text-decoration-thickness:1px}
a:hover{color:var(--green-pale)}
a:focus-visible,button:focus-visible{outline:2px solid var(--green-pale); outline-offset:3px}
p,li,.cmd,.note{overflow-wrap:break-word}

/* Headings are written in sentence case, which is what a search result and a
   screen reader get, and drawn lowercase, which is the app's voice. */
h1,h2,h3{color:var(--text-primary); margin:0; text-transform:lowercase; text-wrap:balance}
h1{font-size:clamp(38px,5.4vw,62px); font-weight:800; letter-spacing:-.03em; line-height:1.04}
h2{font-size:clamp(28px,3.4vw,38px); font-weight:800; letter-spacing:-.025em; line-height:1.1}
h3{font-size:19px; font-weight:700; letter-spacing:-.01em; line-height:1.3}
/* One phrase of a headline in green (what is protected) or violet (who you are). */
h1 em,h2 em{font-style:normal; color:var(--green-bright)}
h1 i,h2 i{font-style:normal; color:var(--purple-light)}
p{margin:0 0 18px; max-width:64ch}
ul,ol{margin:0 0 18px; padding-left:22px; max-width:64ch}
li{margin:8px 0}
strong,b{color:var(--text-primary); font-weight:600}
code{font-family:var(--mono); color:var(--green-pale); font-size:.86em; font-variant-ligatures:none}
hr{border:0; border-top:1px solid var(--hairline); margin:56px 0}
.ui{font-family:var(--ui)}
.lede{font-size:20px; line-height:1.55; color:var(--text-second); max-width:56ch; margin:0}
.note{font-family:var(--mono); color:var(--text-faint); font-size:13px; line-height:1.7;
  font-variant-ligatures:none}
.lbl{display:block; font-family:var(--mono); font-size:12.5px; font-weight:700; letter-spacing:.08em;
  text-transform:uppercase; color:var(--text-second); margin:0 0 12px}
.updated{font-family:var(--mono); color:var(--text-faint); font-size:13px; margin:14px 0 30px}
.stamp{font-family:var(--mono); color:var(--text-faint); font-size:13px; margin:64px 0 0}
.more{font-family:var(--mono); font-size:14.5px; font-weight:600; margin:22px 0 0}

/* frncaa:~/path$ █, the prompt every screen in the app wears. */
.kicker{font-family:var(--mono); font-size:16px; font-weight:700; margin:0 0 22px; white-space:nowrap;
  font-variant-ligatures:none}
.kicker b{color:var(--green-bright); font-weight:700}
.kicker .p{color:var(--text-faint)}
.kicker .seg{color:var(--purple-light)}
.cursor{display:inline-block; width:.6em; height:1.05em; margin-left:.4em; vertical-align:-.16em;
  background:var(--green-bright); animation:blink 1.1s steps(1) infinite}

/* ── sections: air first, then a heading, then the content ──────────────── */
.block{padding:92px 0 0}
.block > h2{margin:0 0 14px}
.block > .lede{margin:0 0 40px}
.block > h2 + :not(.lede){margin-top:34px}
.sec{margin:0; padding:64px 0 0}
.sec h2{margin:0 0 18px}
.sec h3{margin:30px 0 10px}
.cmd{font-family:var(--mono); font-size:13px; color:var(--text-faint); margin:0 0 18px;
  font-variant-ligatures:none}
.cmd::before{content:"$ "; color:var(--green); font-weight:700}
.cmd em{color:var(--purple-light); font-style:normal}

/* ── controls are key caps: a fill and an outline, never bare text ──────── */
.cap,.btn,button{
  display:inline-flex; align-items:center; justify-content:center; gap:10px;
  min-height:52px; padding:0 24px; border-radius:0; cursor:pointer;
  font-family:var(--mono); font-size:15px; font-weight:700; text-transform:lowercase;
  font-variant-ligatures:none; text-decoration:none; color:var(--text-primary);
  background:var(--control); border:1px solid var(--control-border);
  transition:background .15s, border-color .15s;
}
.cap:hover,button:hover{border-color:#fff; color:#fff}
.cap:active,.btn:active,button:active{opacity:.75}
.cap.go,.btn{color:var(--on-green); background:var(--green); border-color:var(--green-bright)}
.cap.go:hover,.btn:hover{background:var(--green-bright); color:var(--on-green)}
.cap.off{color:var(--text-off); background:var(--control-off); border-color:var(--hairline);
  cursor:default}
.caps{display:flex; flex-wrap:wrap; gap:12px; margin:34px 0 0}
form{margin:26px 0 14px; display:flex; flex-wrap:wrap; gap:12px}
form button{min-width:132px; flex:1 1 auto}
.price{color:var(--text-primary); font-weight:700}
.cta{margin:20px 0 4px; max-width:none}
.cta .sub{display:block; margin:8px 0 0}

/* ── cards: solid, square, hairlined ────────────────────────────────────── */
.card{position:relative; background:var(--surface); border:1px solid var(--surface-border);
  padding:24px 26px; margin:0 0 18px}
.card > :last-child{margin-bottom:0}
.card.acc{border-color:rgba(22,196,110,.45); border-left:2px solid var(--green)}
.card.vio{border-color:rgba(123,47,247,.55); border-left:2px solid var(--purple)}
.card.warn{border-color:rgba(255,178,59,.38); border-left:2px solid var(--warning)}
.block .card{margin-top:22px}
.lede + .card{margin-top:30px}
.lede + p{margin-top:22px}

/* Corner brackets mark a selected card in the app. Two on the box, two on the
   empty <i> it carries, because a box only has two pseudo-elements. */
.brk::before,.brk::after,.brk > i:first-child::before,.brk > i:first-child::after{
  content:""; position:absolute; width:11px; height:11px; border:2px solid var(--green);
}
.brk::before{top:-1px; left:-1px; border-right:0; border-bottom:0}
.brk::after{bottom:-1px; right:-1px; border-left:0; border-top:0}
.brk > i:first-child::before{top:-1px; right:-1px; border-left:0; border-bottom:0}
.brk > i:first-child::after{bottom:-1px; left:-1px; border-right:0; border-top:0}

/* ── what the app does: one card per thing ──────────────────────────────── */
.feats{list-style:none; padding:0; max-width:none; margin:0; display:grid; gap:16px;
  grid-template-columns:repeat(4,minmax(0,1fr))}
.feats > li{margin:0; padding:24px 22px 26px; background:var(--surface);
  border:1px solid var(--surface-border)}
.tile{width:44px; height:44px; display:grid; place-items:center; margin:0 0 18px;
  background:rgba(22,196,110,.12); border:1px solid rgba(22,196,110,.5);
  font-family:var(--mono); font-size:14px; font-weight:800; color:var(--green-bright);
  font-variant-ligatures:none}
.feats li:nth-child(4n+3) .tile,.feats li:nth-child(4n) .tile{background:rgba(123,47,247,.16);
  border-color:rgba(160,107,255,.6); color:var(--purple-pale)}
.feats h3{font-size:17.5px; margin:0 0 8px; text-transform:none}
.feats p{margin:0; font-size:15.5px; line-height:1.55; color:var(--text-second); max-width:none}
.aside{font-family:var(--mono); font-size:13.5px; color:var(--text-faint); margin:26px 0 0;
  max-width:none; font-variant-ligatures:none}

/* ── a group of rows, as in the app's settings and contact screens ──────── */
.group{list-style:none; padding:0; max-width:none; background:var(--surface);
  border:1px solid var(--surface-border); margin:0}
.group > li{display:grid; grid-template-columns:minmax(0,1fr) auto; gap:4px 28px; align-items:center;
  padding:24px 26px; margin:0; border-top:1px solid var(--hairline)}
.group > li:first-child{border-top:0}
.group h3{grid-column:1; text-transform:none}
.group p{grid-column:1; margin:0; font-size:16px; color:var(--text-second); max-width:none}
.group .cap{grid-column:2; grid-row:1 / span 2; min-width:260px}

/* Facts, as label and value: the app's info rows. */
.facts{margin:0; background:var(--surface); border:1px solid var(--surface-border)}
.facts div{display:grid; grid-template-columns:118px minmax(0,1fr); gap:16px; padding:15px 22px;
  border-top:1px solid var(--hairline)}
.facts div:first-child{border-top:0}
.facts dt{font-family:var(--mono); font-size:13px; font-weight:600; color:var(--text-faint);
  padding-top:2px}
.facts dd{margin:0; font-size:16px; color:var(--text-primary)}

/* The promises: three statements, side by side, each under a green rule. */
.vows{list-style:none; padding:0; max-width:none; margin:0; display:grid; gap:18px;
  grid-template-columns:repeat(3,minmax(0,1fr))}
.vows > li{margin:0; padding:28px 26px 30px; background:var(--surface);
  border:1px solid var(--surface-border); border-top:2px solid var(--green)}
.vows h3{font-size:22px; font-weight:800; letter-spacing:-.02em; line-height:1.15; margin:0 0 14px}
.vows p{margin:0; font-size:16px; line-height:1.6; color:var(--text-second)}

/* Three points beside a screen. */
.points{list-style:none; padding:0; margin:0; max-width:none}
.points > li{margin:0 0 30px}
.points h3{margin:0 0 6px; text-transform:none; font-size:19px}
.points p{margin:0; color:var(--text-second)}

/* Questions, two to a row. */
.qa{display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:38px 56px}
.qa h3{text-transform:none; margin:0 0 8px}
.qa p{margin:0; color:var(--text-second); max-width:none}
.faq h3{margin:34px 0 8px; text-transform:none}
.faq h2{margin:64px 0 0}

/* ── wide things scroll inside themselves, never the page ───────────────── */
.scroll{overflow-x:auto; -webkit-overflow-scrolling:touch; margin:0 0 18px;
  border:1px solid var(--surface-border); background:var(--panel)}
pre{margin:0; padding:20px 22px; font-family:var(--mono); font-size:12.5px; line-height:1.6;
  color:var(--text-second); white-space:pre; font-variant-ligatures:none}
pre b{color:var(--green-bright); font-weight:600}
pre u{color:var(--purple-light); text-decoration:none}
pre s{color:var(--text-faint); text-decoration:none}
.scroll.code pre{font-size:14px; line-height:1.75; color:var(--text-on-card)}
.term{background:var(--screen)}
.term pre{font-size:14px; line-height:1.9; color:var(--text-second)}
.term pre b{font-weight:700}

table{border-collapse:collapse; width:100%; font-size:15.5px; line-height:1.5; min-width:560px}
th,td{border:1px solid var(--hairline); padding:13px 16px; text-align:left; vertical-align:top}
th{font-family:var(--mono); color:var(--text-second); font-weight:600; font-size:13px;
  text-transform:lowercase; background:var(--surface)}
td{color:var(--text-on-card)}
td b{color:var(--text-primary)}
.yes{color:var(--green-bright)} .no{color:var(--danger-light)}
table.cmp{min-width:900px}
table.cmp thead th{text-transform:none; font-size:14px; color:var(--text-primary)}
table.cmp th[scope=row]{color:var(--text-primary); font-family:var(--ui); font-size:15px;
  text-transform:none; min-width:160px}
table.cmp td:nth-child(2),table.cmp thead th:nth-child(2){background:rgba(22,196,110,.08)}

ul.bare{list-style:none; padding-left:0}
ul.bare li{padding-left:24px; position:relative}
ul.bare li::before{content:"—"; position:absolute; left:0; color:var(--green)}

/* ── hero: the claim over a field of bits (/live.js draws it; without it, the ground) ── */
.bar{position:relative; z-index:2}
.hero{position:relative; padding:76px 0 64px; min-height:min(740px,calc(100vh - 80px))}
#field{position:absolute; z-index:0; top:-96px; left:calc(50% - 50vw); width:100vw; height:calc(100% + 150px);
  pointer-events:none; opacity:0; transition:opacity 1.4s ease-out;
  -webkit-mask-image:linear-gradient(transparent, #000 16%, #000 78%, transparent);
  mask-image:linear-gradient(transparent, #000 16%, #000 78%, transparent)}
#field.on{opacity:1}
.hero-copy{position:relative; z-index:1; max-width:660px}
.hero h1{font-size:clamp(38px,5vw,66px); line-height:1.03; color:#8b8e9a}
.hero h1 em{color:#fff}
.hero .lede{margin:28px 0 0; max-width:46ch}
.hero .cap{padding:0 18px; font-size:14.5px}
.hero .note{margin:20px 0 0}
.online{margin:14px 0 0}
.online i{display:inline-block; width:7px; height:7px; border-radius:50%; margin:0 8px 1px 0;
  background:var(--green-bright); box-shadow:0 0 8px rgba(27,214,118,.9); animation:beat 2.4s ease-in-out infinite}
@keyframes beat{50%{opacity:.35}}
.hud{display:flex; flex-wrap:wrap; width:max-content; max-width:100%; margin:30px 0 0; padding:0;
  background:rgba(7,8,9,.78); border:1px solid var(--surface-border)}
.hud div{padding:11px 18px 12px; border-left:1px solid var(--hairline)}
.hud div:first-child{border-left:0}
.hud dt{font-family:var(--mono); font-size:11.5px; font-weight:600; color:var(--text-faint)}
.hud dd{margin:3px 0 0; font-family:var(--mono); font-size:14px; font-weight:700; color:#fff}
/* The front page carries its colour in the field, so its ground is nearly black. */
body.home::before{background:
  radial-gradient(ellipse 46% 60% at 4% 0%, rgba(22,196,110,.09), transparent 62%),
  linear-gradient(rgba(255,255,255,.024) 1px, transparent 1px) 0 0 / 64px 64px,
  linear-gradient(90deg, rgba(255,255,255,.024) 1px, transparent 1px) 0 0 / 64px 64px}

/* What a colour means, everywhere on the site: who a key belongs to and how long it lives. */
.c-id{--c:var(--amber)} .c-pub{--c:var(--purple-light)} .c-root{--c:var(--sky)}
.c-msg,.c-enc{--c:var(--green-bright)} .c-bad{--c:var(--rose)}
.hues{display:flex; flex-wrap:wrap; gap:8px 20px; margin:0 0 18px; max-width:none; font-family:var(--mono);
  font-size:12.5px; color:var(--text-second)}
.hues span{display:flex; align-items:center; gap:8px}
.hues i{width:9px; height:9px; background:var(--c)}

/* ── the wire view: two phones, the server between them, and every frame of one exchange ── */
.wire{display:grid; grid-template-columns:auto minmax(0,1fr); gap:64px; align-items:center}
.trace{overflow:hidden; background:var(--screen); border:1px solid var(--surface-border); border-radius:var(--r-l);
  font-family:var(--mono); font-size:13.5px; line-height:1.5; box-shadow:0 30px 80px rgba(0,0,0,.6)}
.trace-bar,.trace-wire,.fleg{display:flex; gap:16px; margin:0; max-width:none; padding:12px 20px;
  font-size:12.5px; color:var(--text-faint); white-space:nowrap; overflow:hidden}
.trace-bar{justify-content:space-between; border-bottom:1px solid var(--hairline)}
.trace-bar b{color:var(--green-bright)} .trace-bar i{font-style:normal; color:var(--purple-light)}
.trace-wire{border-top:1px solid var(--hairline)}
.trace-wire span{flex:none}
.trace-wire code{flex:1 1 0; min-width:0; color:var(--purple-pale); font-size:12.5px; overflow:hidden}
/* The lane: the three machines on a rail of cells, and one packet of cells crossing it a cell at a time. */
.lane{position:relative; display:grid; grid-template-columns:repeat(3,1fr); padding:24px 0 18px;
  border-bottom:1px solid var(--hairline); text-align:center}
.lane::before{content:""; position:absolute; left:16.67%; right:16.67%; top:46px; height:2px;
  background:repeating-linear-gradient(90deg,rgba(255,255,255,.36) 0 2px,transparent 2px 8px)}
.node b{display:block; font-size:12.5px; font-weight:700; color:#fff}
.node small{display:block; font-size:11.5px; color:var(--text-faint)}
.dev{position:relative; z-index:1; display:block; margin:0 auto 10px; background:var(--screen);
  border:1.5px solid rgba(255,255,255,.7)}
.dev.ph{width:28px; height:46px}
.dev.ph::after{content:""; position:absolute; left:9px; right:9px; bottom:5px; border-top:1.5px solid rgba(255,255,255,.7)}
.dev.sv{width:46px; height:32px; margin:7px auto 17px}
.dev.sv::before{content:""; position:absolute; left:0; right:0; top:14px; border-top:1.5px solid rgba(255,255,255,.7)}
.keys{display:flex; flex-wrap:wrap; justify-content:center; gap:4px; margin-top:7px}
.kc{font-style:normal; font-size:10.5px; font-weight:700; padding:1px 6px; color:var(--c);
  border:1px solid var(--hairline); border-color:color-mix(in srgb,var(--c) 45%,transparent); border-radius:2px}
.kc.id{--c:var(--amber)} .kc.root,.kc.ck{--c:var(--sky)} .kc.mk{--c:var(--green-bright)}
.pkt{position:absolute; z-index:2; top:44px; left:16.67%; width:var(--pw,14px); height:6px;
  margin-left:calc(var(--pw,14px) / -2);
  background:repeating-linear-gradient(90deg,var(--c,var(--green-bright)) 0 6px,transparent 6px 8px);
  animation:shuttle 10s steps(60) infinite}
.s1{--pw:6px} .s2{--pw:14px} .s3{--pw:30px} .s4{--pw:46px} .s5{--pw:62px}
@keyframes shuttle{0%,8%{left:16.67%} 42%,58%{left:83.33%} 92%,100%{left:16.67%}}
@keyframes fly-out{from{left:16.67%} to{left:83.33%}}
@keyframes fly-in{from{left:83.33%} to{left:16.67%}}
@keyframes key-new{0%,75%{color:var(--on-green); background:var(--c); border-color:var(--c)}}
/* The controls the script wakes: a reader sets the pace. */
.ctl{display:none; align-items:center; gap:8px; padding:10px 20px; border-bottom:1px solid var(--hairline)}
.trace.run .ctl{display:flex}
.ctl button{min-height:34px; min-width:40px; padding:0 12px; border-radius:var(--r-s); font-family:var(--mono);
  font-size:12.5px; font-weight:700; color:var(--text-primary); background:var(--surface);
  border:1px solid var(--surface-border)}
.ctl .pl,.trace.held .ctl .pz{display:none} .trace.held .ctl .pl{display:inline}
.dots{flex:1 1 0; min-width:0; display:flex; justify-content:flex-end; gap:5px}
.dots i{flex:0 0 7px; height:7px; box-shadow:inset 0 0 0 1px rgba(255,255,255,.4)}
.dots i.was{background:rgba(255,255,255,.5); box-shadow:none} .dots i.on{background:var(--green-bright); box-shadow:none}
/* The frames: a line each, with its parts in order. */
.frames{list-style:none; margin:0; max-width:none; padding:10px 20px 14px}
.frames li{padding:10px 0}
.frames li + li{border-top:1px solid var(--hairline)}
.fl{display:flex; align-items:baseline; gap:12px; color:var(--text-primary)}
.fl .dir{color:var(--c,var(--green-bright)); font-weight:700}
.fl b{font-weight:700; color:#fff}
.fl .sz{margin-left:auto; color:var(--text-faint)}
.fbar{display:flex; flex-wrap:wrap; gap:4px; margin:9px 0 0}
.fbar i,.fleg i{font-style:normal; border:1px solid rgba(255,255,255,.4); border-radius:2px}
.fbar i{flex:1 1 auto; padding:4px 9px; font-size:11.5px; font-weight:600; white-space:nowrap; color:var(--text-primary)}
.fbar .id,.fleg .id{border-color:var(--amber); color:var(--amber); background:rgba(255,194,77,.1)}
.fbar .pub,.fleg .pub{border-color:var(--purple-light); color:var(--purple-pale); background:rgba(160,107,255,.12)}
.fbar .enc,.fleg .enc{border-color:var(--green-bright); background:var(--green-bright); color:var(--on-green)}
.fnote{display:flex; align-items:flex-start; gap:14px; margin:9px 0 0}
.fnote small{font-size:12px; line-height:1.55; color:var(--text-faint)}
.pv.mini{flex:none; width:108px; background:none; border:0}
.trace.sheet{margin:22px 0; box-shadow:none}
.trace.sheet .fnote small{max-width:76ch}
/* ── the bill: a perimeter per provider under its mark, a tile per service, its monthly cost on top ── */
.brand{flex:none; width:1em; height:1em; fill:currentColor}
.cap .brand{width:18px; height:18px}
.bill{display:grid; grid-template-columns:repeat(9,minmax(0,1fr)); gap:36px 12px; margin:30px 0 0;
  font-family:var(--mono)}
.card .bill{grid-template-columns:repeat(3,minmax(0,1fr))}
.card{--zone-ground:var(--surface)}
.zone{position:relative; grid-column:span var(--n); min-width:0; padding:30px 6px 24px;
  border:1px dashed rgba(255,255,255,.32); border-radius:var(--r-m)}
.zname,.zsum{position:absolute; left:50%; transform:translateX(-50%); display:flex; align-items:center; gap:7px;
  margin:0; max-width:none; padding:0 8px; background:var(--zone-ground,var(--bg)); line-height:22px; white-space:nowrap}
.zname{top:-12px; font-size:12.5px; font-weight:700; color:#fff}
.zname .brand{width:15px; height:15px}
.zsum{bottom:-12px; font-size:11.5px; color:var(--text-faint)}
.tag,.sub{padding:0 7px; border-radius:2px; font-size:12.5px; font-weight:700; line-height:20px;
  color:var(--green-bright); background:var(--screen); box-shadow:inset 0 0 0 1px var(--green-bright)}
.tag.zero,.sub.zero{color:var(--text-faint); box-shadow:inset 0 0 0 1px rgba(255,255,255,.26)}
.zone ul{list-style:none; display:grid; grid-template-columns:repeat(var(--n),minmax(0,1fr)); gap:4px; margin:0;
  max-width:none; padding:0}
.zone li{min-width:0; padding:0 4px; display:flex; flex-direction:column; align-items:center; text-align:center}
.tag{position:relative; z-index:1; margin-bottom:-7px}
.ico{width:48px; height:48px; padding:12px; border:1px solid rgba(255,255,255,.42); border-radius:2px;
  background:var(--screen); color:#fff; fill:none; stroke:currentColor; stroke-width:1.4}
.ico .led{stroke:var(--green-bright); stroke-width:2.6; stroke-linecap:square; animation:beat 1.8s steps(2) infinite}
.zone li b{margin-top:9px; font-size:12px; font-weight:700; line-height:1.35; color:#fff}
.zone li small{font-size:11px; line-height:1.45; color:var(--text-faint)}
.meter{display:flex; gap:3px; height:24px; margin:34px 0 12px; font-family:var(--mono); font-size:11.5px; font-weight:700}
.meter i{min-width:5px; overflow:hidden; background:#eef0f3; color:var(--on-green); font-style:normal;
  line-height:24px; white-space:nowrap; text-indent:10px}
.meter i:nth-child(2){opacity:.6} .meter i:nth-child(3){opacity:.35}
@media (max-width:900px){.bill{grid-template-columns:repeat(3,minmax(0,1fr))}}
.proto{margin:26px 0}
.block > .proto,.doc + .proto{margin:40px 0 0}
.fleg{flex-wrap:wrap; gap:6px 18px; border-top:1px solid var(--hairline); white-space:normal}
.fleg span{display:flex; align-items:center; gap:7px}
.fleg i{width:10px; height:10px; border-radius:0}
/* Once the script plays it: one frame open, the ones before it folded to a line. */
.trace.run .frames{min-height:340px}
.trace.run .frames li{display:none; border:0; padding:5px 0}
.trace.run .frames li.was{display:block; opacity:.5}
.trace.run .frames li.was .fbar,.trace.run .frames li.was .fnote{display:none}
.trace.run .frames li.on{display:block; padding:9px 0 4px; animation:rise .6s steps(4)}
@keyframes rise{from{opacity:0; transform:translateY(6px)}}
.trace.run .pkt{animation:none; opacity:0}
.trace.run .lane.out .pkt{opacity:1; animation:fly-out 3s steps(32) both}
.trace.run .lane.in .pkt{opacity:1; animation:fly-in 3s steps(32) both}
.trace.run .lane.k-id .kc.id,.trace.run .lane.k-root .kc.root,.trace.run .lane.k-root .kc.ck,
.trace.run .lane.k-msg .kc.mk{animation:key-new 5s steps(1)}

/* ── the protocol, drawn: three figures that move ── */
.proto{display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:16px}
.proto figure{margin:0; overflow:hidden; background:var(--surface); border:1px solid var(--surface-border);
  border-radius:var(--r-l)}
.proto figcaption{padding:20px 22px 24px; font-size:15.5px; color:var(--text-on-card)}
.proto figcaption b{display:block; margin:0 0 8px; font-size:17px; color:#fff}
/* Drawn the way the field on the front page is: square cells, hollow for a 0 and filled for a 1,
   and every line a row of cells. Nothing glides; motion goes a cell at a time. */
.pv{--c:initial; display:block; width:100%; height:auto; background:var(--screen); border-bottom:1px solid var(--hairline)}
.pv path{fill:none; stroke:rgba(255,255,255,.38); stroke-width:2; stroke-dasharray:2 5}
.pv .rail{stroke:rgba(255,255,255,.18); stroke-dasharray:2 8}
.pv .flow{stroke:#fff; stroke-opacity:.4}
.pv .run{stroke:#fff; stroke-dasharray:2 68; animation:run 4.2s steps(10) infinite}
.pv rect{fill:#0b0c10; stroke:rgba(255,255,255,.55); stroke-width:1.5}
.pv path[class*="c-"]{stroke:var(--c)}
.pv rect[class*="c-"]{stroke:var(--c); fill:color-mix(in srgb,var(--c) 18%,#0b0c10)}
.pv .ticks rect{stroke:var(--green-bright); stroke-width:1.2; fill:rgba(27,214,118,.22)}
.pv rect.hot{fill:var(--c,var(--green-bright)); stroke:var(--c,var(--green-bright))}
.pv rect.pulse{fill:none; stroke:var(--c,var(--green-bright)); transform-box:fill-box; transform-origin:center;
  animation:pulse 4s steps(6) infinite}
.pv text{font-family:var(--mono); font-size:10.5px; font-weight:600; fill:var(--text-faint)}
.pv text[class*="c-"]{fill:var(--c)}
.pv .lit4{animation:lit4 12s steps(1) infinite}
.pv .d1{animation-delay:3s} .pv .d2{animation-delay:6s} .pv .d3{animation-delay:9s}
.pv .b0{stroke:rgba(255,255,255,.2); stroke-width:1; stroke-dasharray:none}
.pv .b1{fill:#e9ebef; stroke:none}
.pv .b1.v{fill:var(--purple-light)} .pv .b1.am{fill:var(--amber)} .pv .b1.ro{fill:var(--rose)}
.pv rect.bad{fill:var(--rose); stroke:none}
.pv rect.fix{fill:var(--green-bright); stroke:none; animation:mend 8s steps(1) infinite}
.pv .rule{stroke:rgba(255,255,255,.3); stroke-width:1; stroke-dasharray:none}
.pv .tw{animation:tw 4.5s steps(2) infinite}
.pv .shift{animation:shift 36s steps(30) infinite}
.pv .up{stroke:var(--green-bright); animation:climb 6s steps(2) infinite}
.pv rect.sib{fill:rgba(160,107,255,.22); stroke:var(--purple-light)}
.pv .ag{stroke:var(--green-bright)} .pv .pf{stroke:var(--purple-light)}
.pv .no{fill:none; stroke:rgba(255,255,255,.3)}
.pv .broken{fill:none; stroke:var(--rose); stroke-dasharray:3 3}
.pv .fly{animation:relay 9s steps(13) infinite}
.pv text.w{fill:var(--text-primary)} .pv text.g{fill:var(--green-bright)} .pv text.v{fill:var(--purple-light)}
.pv text.ink{fill:var(--on-green); font-weight:700}
.pv .ty{animation:typed 16s steps(1) infinite backwards}
@keyframes tw{50%{opacity:.3}}
@keyframes mend{0%{fill:var(--rose)} 30%{fill:var(--green-bright)}}
@keyframes shift{to{transform:translateX(-240px)}}
@keyframes climb{0%,100%{stroke-opacity:.4} 50%{stroke-opacity:1}}
@keyframes relay{0%,6%{transform:translateX(0)} 44%,56%{transform:translateX(90px)} 94%,100%{transform:translateX(182px)}}
@keyframes typed{0%{opacity:0} 4%{opacity:1} 94%{opacity:0}}
@keyframes run{to{stroke-dashoffset:-70}}
@keyframes pulse{0%{transform:scale(.5); opacity:.9} 100%{transform:scale(1.25); opacity:0}}
@keyframes lit4{
  0%{fill:var(--c,var(--green-bright)); stroke:var(--c,var(--green-bright))}
  25%{fill:color-mix(in srgb,var(--c,#fff) 14%,#0b0c10); stroke:color-mix(in srgb,var(--c,#fff) 60%,transparent)}}

/* The app's real screens, in the artwork's phone frame. */
.phones{display:flex; align-items:flex-start; gap:22px}
.phone{flex:none; width:264px; margin:0; border-radius:36px; padding:6px; background:#1b1c23;
  border:1px solid rgba(255,255,255,.22);
  box-shadow:0 30px 80px rgba(0,0,0,.7), 0 0 70px rgba(22,196,110,.10)}
.phone img{display:block; width:100%; height:auto; border-radius:30px}
.phones .phone + .phone{margin-top:64px}
.solo .phone{width:300px}

/* ── two columns ────────────────────────────────────────────────────────── */
.grid{display:grid; grid-template-columns:1.3fr 1fr; gap:22px 56px; align-items:start}
.grid.flip{grid-template-columns:.85fr 1.4fr}
.grid.even{grid-template-columns:1fr 1fr}
.grid.shot{grid-template-columns:auto minmax(0,1fr); gap:72px; align-items:center}
.grid > div > :last-child{margin-bottom:0}
.indent{margin-left:24px}

/* The closing panel sits on the artwork's ground again. */
.final{margin-top:104px; padding:56px 56px 60px; border:1px solid var(--surface-border);
  background:
    radial-gradient(ellipse 46% 90% at 0% 100%, rgba(22,196,110,.16), transparent 62%),
    radial-gradient(ellipse 50% 100% at 100% 0%, rgba(123,47,247,.22), transparent 64%),
    var(--panel)}
.final h2{margin:0 0 12px}
.final .lede{margin:0 0 36px}
.final .group{background:rgba(18,19,26,.72)}

footer{border-top:1px solid var(--hairline); margin-top:104px; padding:56px 0 64px;
  font-size:15px; color:var(--text-faint)}
footer nav{display:grid; grid-template-columns:1.4fr repeat(3,minmax(0,1fr)); gap:28px; margin:0 0 36px}
footer nav > div > b{display:block; font-family:var(--mono); font-size:13px; color:var(--text-second);
  font-weight:700; margin:0 0 12px}
footer nav a{display:block; color:var(--text-body); text-decoration:none; padding:6px 0}
footer nav a:hover{color:var(--green-bright)}
footer nav a.logo{display:flex; padding:0; margin:0 0 14px}
footer nav p{margin:0; max-width:30ch; font-size:14.5px; line-height:1.6}
footer p{font-size:14px; max-width:none; margin:0 0 6px}
/* The legal pages, in full words and full contrast: the one row of the footer nobody should have to look for. */
footer .legal{display:flex; flex-wrap:wrap; gap:6px 30px; margin:0 0 26px; padding:18px 0;
  border-top:1px solid var(--hairline); border-bottom:1px solid var(--hairline); font-family:var(--mono)}
footer .legal a{padding:6px 0; color:#fff; font-weight:700}
.note.legal{margin:10px 0 0} .note.legal a{color:var(--text-primary)}
.final .note.legal,.get + .note.legal{margin-top:22px}

/* ── a page that is read top to bottom: text keeps a measure, tables may
   use the whole width ─────────────────────────────────────────────────── */
.doc{padding-top:64px}
.doc h1{margin:0 0 22px; max-width:20ch}
.doc > h2{margin:56px 0 14px}
.doc > h3{margin:30px 0 8px}
.doc .lede{max-width:60ch}
.doc .block{padding-top:76px}
.doc .card,.doc .scroll.code,.doc .facts{max-width:820px}
.doc .grid .card{max-width:none}
.announcement{white-space:normal; margin:0 0 26px}
.doc textarea,.doc input{width:100%; max-width:820px; font:inherit; color:var(--text-on-card);
  background:var(--control-off); border:1px solid var(--control-border); border-radius:0; padding:12px}
.doc form button{flex:0 0 auto}

/* ── the report form: one field under another, as in the app's report sheet ── */
form.report{display:block; max-width:680px; margin:34px 0 0}
.field{display:block; margin:0 0 28px; padding:0; border:0; min-width:0; max-width:none}
.field label,.field legend{display:block; font-family:var(--mono); font-size:13px; font-weight:700;
  color:var(--text-second); margin:0 0 9px; padding:0}
.field input[type=text],.field input[type=email],.field textarea{display:block; width:100%; max-width:none;
  min-height:52px; font:inherit; color:var(--text-primary); background:var(--control-off);
  border:1px solid var(--control-border); border-radius:0; padding:13px 14px}
.field textarea{line-height:1.55; resize:vertical}
.field input:focus-visible,.field textarea:focus-visible{outline:2px solid var(--green-pale); outline-offset:2px}
.hint{display:block; font-size:14.5px; color:var(--text-faint); margin:8px 0 0}
/* One reason, picked from a list where the whole row is the target. */
.pick{display:flex !important; align-items:center; gap:14px; min-height:52px; margin:0 !important;
  padding:0 16px !important; background:var(--surface); border:1px solid var(--surface-border);
  border-top-width:0; cursor:pointer; font-family:var(--ui) !important; font-size:16px !important;
  font-weight:400 !important; color:var(--text-primary) !important}
legend + .pick{border-top-width:1px}
.pick input{appearance:none; -webkit-appearance:none; flex:none; width:22px; height:22px; margin:0;
  background:var(--control); border:1px solid var(--control-border); border-radius:0;
  display:grid; place-items:center}
.pick input:checked{border-color:var(--danger)}
.pick input:checked::before{content:""; width:10px; height:10px; background:var(--danger)}
.pick input:focus-visible{outline:2px solid var(--green-pale); outline-offset:3px}
.pick:has(input:checked) span{font-weight:600}
/* A field for programs that fill in everything: off the page, out of the tab order. */
.hp{position:absolute; left:-9999px; width:1px; height:1px; overflow:hidden}
button.stop,.cap.stop{color:#1a0600; background:var(--danger); border-color:var(--danger-light); min-width:220px}
button.stop:hover,.cap.stop:hover{background:var(--danger-light); color:#1a0600; border-color:#fff}

/* One scale of corners for the whole site: nothing cut square, and only a tag is a pill. */
.cap,button,.btn,.tile,.doc textarea,.doc input,.field input[type=text],.field input[type=email],
.field textarea{border-radius:var(--r-s)}
.card,.feats > li,.vows > li,.facts,.group,.scroll,.hud{border-radius:var(--r-m)}
.card.brk{border-radius:0}
.hud,.facts,.group{overflow:hidden}
.scroll table{border-style:hidden}
.final{border-radius:var(--r-l)}

@media (max-width:1000px){
  .feats{grid-template-columns:repeat(2,minmax(0,1fr))}
  .hero{padding:36px 0 40px; min-height:0}
  .wire{grid-template-columns:minmax(0,1fr); gap:40px; justify-items:center}
  .wire .trace{width:100%; min-width:0}
  .proto{grid-template-columns:1fr; max-width:560px}
  .phones{justify-content:center}
  .vows{grid-template-columns:1fr}
  .grid.shot{grid-template-columns:1fr; gap:44px}
  .solo{display:flex; justify-content:center}
  footer nav{grid-template-columns:repeat(2,minmax(0,1fr))}
  footer nav > div:first-child{grid-column:1 / -1}
}
@media (max-width:760px){
  :root{--gut:20px}
  body{font-size:16.5px}
  .bar{padding:14px var(--gut)}
  .bar nav{margin-left:-11px; width:100%}
  .block{padding-top:68px}
  .lede{font-size:18.5px}
  .phones{gap:12px}
  .phone{width:calc(50% - 6px); max-width:230px; border-radius:26px; padding:4px}
  .phone img{border-radius:22px}
  .phones .phone + .phone{margin-top:36px}
  .solo .phone,.wire .phone{width:260px; max-width:none; border-radius:34px; padding:6px}
  .solo .phone img,.wire .phone img{border-radius:28px}
  .hud{width:100%; display:grid; grid-template-columns:1fr 1fr}
  .hud div:nth-child(odd){border-left:0}
  .hud div:nth-child(n+3){border-top:1px solid var(--hairline)}
  .trace{font-size:12.5px}
  .frames,.trace-bar,.trace-wire,.fleg{padding-left:14px; padding-right:14px}
  .trace-bar span + span{display:none}
  .kc{padding:1px 3px; font-size:9.5px}
  .ctl{padding-left:14px; padding-right:14px}
  .zone li{padding:0 1px}
  .keys{gap:2px}
  .trace.run .frames{min-height:470px}
  .grid,.grid.flip,.grid.even,.qa{grid-template-columns:1fr}
  .qa{gap:30px}
  .group > li{grid-template-columns:1fr; padding:22px 20px}
  .group .cap{grid-column:1; grid-row:auto; justify-self:stretch; margin-top:14px; min-width:0;
    padding:0 14px; font-size:14px}
  .caps .cap{flex:1 1 100%}
  .facts div{grid-template-columns:96px minmax(0,1fr); padding:14px 18px}
  .indent{margin-left:0}
  .final{margin-top:76px; padding:32px 16px}
  .final .group > li{padding:20px 16px}
  footer{margin-top:76px}
}
@media (max-width:520px){
  .feats{grid-template-columns:1fr; gap:12px}
  .feats > li{display:grid; grid-template-columns:44px minmax(0,1fr); gap:6px 16px; padding:20px 18px 22px}
  .feats .tile{grid-row:1 / span 2; margin:0}
  .feats h3{margin:0; align-self:center}
  .feats p{grid-column:2}
}
`;

/* ── components ──────────────────────────────────────────────────────────── */

/**
 * The logo: the app's icon and the two-weight wordmark, as on the App Store
 * artwork. It is the way home from every page. The icon is decorative here
 * (empty alt): the wordmark beside it carries the name.
 */
const LOGO =
  `<a class="logo" href="/" aria-label="Frncaa home"><img src="/apple-touch-icon.png" width="38" height="38" alt="">` +
  `<span class="word"><b>frncaa</b></span></a>`;

/** frncaa:~/<path>$ █, the prompt every screen in the app wears, over a page's heading. */
const kicker = (path) =>
  `<p class="kicker" aria-hidden="true"><b>frncaa</b><span class="p">:~/</span>` +
  `<span class="seg">${path}</span><span class="p">$</span><span class="cursor"></span></p>`;

/**
 * One of the app's real screens, in a phone frame. They are the App Store
 * screenshots, scaled down; `eager` is for the ones at the top of the home page.
 */
const SHOT_SIZE = 'width="570" height="1240"';
const shot = (name, alt, eager = false) =>
  `<figure class="phone"><img src="/shots/${name}.webp" ${SHOT_SIZE} alt="${alt}" ` +
  `${eager ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async"></figure>`;

/**
 * The pages a visitor chooses between. The legal pages are in the footer: they
 * are looked for, not browsed.
 */
const NAV = [
  ["security", "security"],
  ["open-source", "open source"],
  ["compare", "compare"],
  ["faq", "faq"],
  ["donate", "donate"],
];

const bar = (path) => `<header class="bar">${LOGO}
  <nav aria-label="main">${NAV.map(
    ([to, label]) => `<a href="/${to}"${to === path ? ' aria-current="page"' : ""}>${label}</a>`,
  ).join("")}<a class="cap" href="${ORG_URL}">github</a></nav>
</header>`;

/** A section of a long write-up: the command that would print it, then the output. */
const sec = (cmd, body) => `<section class="sec"><p class="cmd" aria-hidden="true">${cmd}</p>${body}</section>`;

/** A section of a page a visitor reads: a real heading, a sentence under it when there is one, then the content. */
const block = (id, heading, body, lede = "") =>
  `<section class="block" id="${id}"><h2>${heading}</h2>${lede ? `<p class="lede">${lede}</p>` : ""}${body}</section>`;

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

/**
 * Markup to the plain text a machine-readable field wants. Tags are removed
 * until none is left, so removing one cannot leave another behind, and `&amp;`
 * is decoded last, so `&amp;lt;` comes out as the text `&lt;` and not as `<`.
 */
function plain(markup) {
  let text = String(markup);
  let before;
  do {
    before = text;
    text = text.replace(/<[^>]+>/g, "");
  } while (text !== before);
  return text.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

/**
 * A structured-data block. `type="application/ld+json"` is data: the HTML
 * parser does not execute it, CSP does not gate it, and the site still runs no
 * JavaScript. `<` is escaped so no value can close the element early.
 */
const ld = (data) =>
  `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", ...data }).replace(/</g, "\\u003c")}</script>`;

/**
 * Every indexable page, and the day what it says last changed. The sitemap
 * prints both, each page prints its own (in view and as dateModified), so a
 * date here is a claim: change it when the page's content changes, and only
 * then.
 *
 * /supporters is NOT here, and must not be: it needs the database and is served
 * from the origin, so it is not this Worker's to list. /android is unlisted.
 */
const SITEMAP = [
  ["/", "2026-12-22"],
  ["/security", "2026-12-26"],
  ["/open-source", "2026-12-22"],
  ["/compare", "2026-12-22"],
  ["/faq", "2026-12-22"],
  ["/post-quantum-messaging", "2026-12-22"],
  ["/donate", "2026-12-22"],
  ["/support", "2026-12-21"],
  ["/privacy", "2026-12-26"],
  ["/terms", "2026-12-26"],
  ["/eula", "2026-12-19"],
  ["/legal", "2026-12-26"],
  ["/law-enforcement", "2026-12-26"],
];

const CHANGED = new Map(SITEMAP);
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
/** "2026-12-22" as "22 December 2026". */
const longDate = (day) => {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
};
/** The line at the foot of a page that says when it last changed. */
const stamp = (day) => `<p class="stamp">this page last changed on <time datetime="${day}">${longDate(day)}</time></p>`;

const AUTHOR_ID = `${SITE_ORIGIN}/#author`;
const WEBSITE_ID = `${SITE_ORIGIN}/#website`;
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
/* ── Figures ─────────────────────────────────────────────────────────────────
 * The pictures the pages explain themselves with: small SVG drawings that move
 * with CSS alone, so they run on every page without a script and stop for
 * reduced motion. Each is drawn on a 320-wide grid and sits in a card with its
 * caption (`figs`); a phone shows the same drawing at the same size.
 *
 * Every number in them is the protocol's or HQC-256's own.
 * test/figures.test.mjs holds them to docs/architecture/e2ee-protocol.md and
 * to the vendored HQC parameters, so a figure cannot drift from the code.
 */
/**
 * A figure. Each flowing line gets a second path over it: one lit cell that
 * runs along the dim ones, the way a bit travels round a ring of the field.
 */
const fig = (label, body, height = 190) =>
  `<svg class="pv" viewBox="0 0 320 ${height}" role="img" aria-label="${label}">${body.replace(
    /<path class="flow([^"]*)" d="([^"]+)"\/>/g,
    (flow, cls, d) => `${flow}<path class="run${cls}" d="${d}"/>`,
  )}</svg>`;
/** A square cell centred on a point: hollow unless its class fills it. */
const cell = (cx, cy, half, cls = "") =>
  `<rect${cls ? ` class="${cls}"` : ""} x="${Math.round((cx - half) * 10) / 10}" y="${Math.round((cy - half) * 10) / 10}" width="${2 * half}" height="${2 * half}"/>`;
/** What the colours of the figures stand for. */
const HUES = `<p class="hues"><span class="c-id"><i></i>identity</span><span class="c-pub"><i></i>public key material</span><span class="c-root"><i></i>root and chain keys</span><span class="c-msg"><i></i>message keys, sealed content</span><span class="c-bad"><i></i>noise, or an attacker</span></p>`;
const figure = (svg, title, text) => `<figure>${svg}<figcaption><b>${title}</b>${text}</figcaption></figure>`;
const figs = (...items) => `<div class="proto">${items.join("")}</div>`;

/** A fixed stream of bits, so a figure is the same picture on every load. */
function bitsOf(seed, count, share) {
  let state = seed >>> 0;
  return Array.from({ length: count }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296 < share ? 1 : 0;
  });
}

const ROW = 30;
const ROW_X = 56;
const PITCH = 8;
const CELL = 6;
const ROW_W = ROW * PITCH - (PITCH - CELL);

/** One row of bit cells as two paths: the zeros outlined, the ones filled. A 2 leaves the cell empty. */
function bitRow(bits, x, y, cls = "") {
  const cells = (want) =>
    bits.map((bit, i) => (bit === want ? `M${x + i * PITCH} ${y}h${CELL}v${CELL}h-${CELL}z` : "")).join("");
  return `<path class="b0" d="${cells(0)}"/><path class="b1${cls ? ` ${cls}` : ""}" d="${cells(1)}"/>`;
}
const bitCell = (i, y, cls, delay = 0) =>
  `<rect class="${cls}" x="${ROW_X + i * PITCH}" y="${y}" width="${CELL}" height="${CELL}"${
    delay ? ` style="animation-delay:${delay}s"` : ""
  }/>`;
const sparseRow = (...ones) => Array.from({ length: ROW }, (_, i) => (ones.includes(i) ? 1 : 0));

/* HQC-256, from native/hqc/upstream/src/ref/hqc-5/parameters.h. */
const HQC_N = "57,637";
const HQC_CODE_BITS = "57,600";
const HQC_KEY_ONES = 132;
const HQC_SEAL_ONES = 150;
const HQC_PK = "7,237 B";
const HQC_CT = "14,421 B";

/* A toy code for the drawings: each bit written three times, so a wrong cell is outvoted. */
const TOY_CODE = Array.from({ length: ROW }, (_, i) => (i % 6 < 3 ? 1 : 0));
const TOY_NOISE = sparseRow(1, 5, 7, 10, 14, 16, 20, 23, 25, 28);
const TOY_SLIPS = TOY_NOISE.flatMap((bit, i) => (bit ? [i] : []));
const TOY_H = bitsOf(7, ROW, 0.5);

const FIG_HQC_KEY = fig(
  "An HQC key: two secret rows that are almost all zeros, a random public row, and their scrambled sum",
  `<text class="c-id" x="14" y="32">x</text>${bitRow(sparseRow(4, 21), ROW_X, 26, "am")}
<text class="c-id" x="14" y="50">y</text>${bitRow(sparseRow(11, 26), ROW_X, 44, "am")}
<text class="c-id" x="${ROW_X}" y="68">secret: ${HQC_KEY_ONES} ones in ${HQC_N} bits, each</text>
<text x="14" y="96">h</text><clipPath id="hqc-h"><rect x="${ROW_X}" y="88" width="${ROW_W}" height="${CELL + 2}"/></clipPath>
<g clip-path="url(#hqc-h)"><g class="shift">${bitRow(TOY_H, ROW_X, 90)}${bitRow(TOY_H, ROW_X + ROW * PITCH, 90)}</g></g>
<text x="${ROW_X}" y="114">public; h·y sums turned copies of h</text>
<text class="c-pub" x="14" y="146">s</text>${bitRow(bitsOf(21, ROW, 0.5), ROW_X, 140, "v")}
<text class="c-pub" x="${ROW_X}" y="164">s = x + h·y   public, looks random</text>`,
);

const FIG_HQC_SEAL = fig(
  "Sealing with HQC: a codeword plus heavy noise gives a row that looks random",
  `<text x="10" y="32">code</text>${bitRow(TOY_CODE, ROW_X, 26)}
<text class="c-bad" x="10" y="52">noise</text>${bitRow(TOY_NOISE, ROW_X, 46, "ro tw")}
<path class="rule" d="M${ROW_X} 62H${ROW_X + ROW_W}"/>
<text class="c-pub" x="10" y="78">v</text>${bitRow(
    TOY_CODE.map((bit, i) => bit ^ TOY_NOISE[i]),
    ROW_X,
    72,
    "v",
  )}
<text class="c-pub" x="10" y="100">u</text>${bitRow(bitsOf(5, ROW, 0.5), ROW_X, 94, "v")}
<text x="${ROW_X}" y="124">v = code + s·r2 + e</text>
<text x="${ROW_X}" y="140">u = r1 + h·r2</text>
<text x="${ROW_X}" y="166">sent: u, v and a salt, ${HQC_CT}</text>`,
);

const FIG_HQC_OPEN = fig(
  "Opening with HQC: subtracting leaves the codeword with many wrong bits, and the decoder corrects them",
  `<text x="10" y="32">v−u·y</text>${bitRow(
    TOY_CODE.map((bit, i) => (TOY_NOISE[i] ? 2 : bit)),
    ROW_X,
    26,
  )}${TOY_SLIPS.map((i) => bitCell(i, 26, "bad")).join("")}
<text x="${ROW_X}" y="50">the code, with many bits wrong</text>
<path d="M176 58V72"/><text x="173" y="81">v</text><text x="188" y="72">decode</text>
<text x="10" y="96">code</text>${bitRow(
    TOY_CODE.map((bit, i) => (TOY_NOISE[i] ? 2 : bit)),
    ROW_X,
    90,
  )}${TOY_SLIPS.map((i, k) => bitCell(i, 90, "fix", k * 0.6)).join("")}
<text x="${ROW_X}" y="114">Reed-Muller, then Reed-Solomon</text>
<path d="M176 122V136"/><text x="173" y="145">v</text>
<rect class="hot c-root" x="112" y="148" width="128" height="26"/><text class="ink" x="131" y="165">32-byte secret</text>`,
);

/**
 * A binary hash tree with one leaf's path to the root lit and the siblings
 * along it marked: those siblings are the proof. `lit` is the leaf's index.
 */
function tree(levels, lit, { x0 = 20, x1 = 300, y0 = 26, y1 = 146, leaf = 10, dot = 5, root = 8 } = {}) {
  const at = (level, i) => [
    Math.round((x0 + ((x1 - x0) * (i + 0.5)) / 2 ** level) * 10) / 10,
    Math.round((y0 + ((y1 - y0) * level) / levels) * 10) / 10,
  ];
  const onPath = (level, i) => lit >> (levels - level) === i;
  let edges = "";
  let nodes = "";
  for (let level = 0; level < levels; level++) {
    for (let i = 0; i < 2 ** level; i++) {
      for (const child of [2 * i, 2 * i + 1]) {
        const [ax, ay] = at(level, i);
        const [bx, by] = at(level + 1, child);
        const up = onPath(level + 1, child)
          ? ` class="up" style="animation-delay:${((levels - level - 1) * 0.7).toFixed(1)}s"`
          : "";
        edges += `<path${up} d="M${ax} ${ay}L${bx} ${by}"/>`;
      }
    }
  }
  for (let level = 0; level <= levels; level++) {
    for (let i = 0; i < 2 ** level; i++) {
      const [x, y] = at(level, i);
      const cls = level === 0 ? "hot c-id" : onPath(level, i) ? "hot" : onPath(level, i ^ 1) ? "sib" : "";
      nodes += cell(x, y, level === levels ? leaf / 2 : level === 0 ? root : dot, cls);
    }
  }
  return edges + nodes;
}

const FIG_TREE = fig(
  "A hash tree: one weekly key, its path to the root inside your id, and the hashes that prove it",
  `${tree(3, 5, { y0: 32, y1: 138 })}<text class="c-id" x="176" y="30">root, inside your id</text>
<text x="20" y="174">one key a week, 512 weeks</text>`,
);

const FIG_TREE_PROOF = fig(
  "The prekey tree: 512 weekly keys under one root, with one key's nine-hash proof marked",
  `${tree(4, 9, { x0: 12, x1: 308, y0: 24, y1: 132, leaf: 8, dot: 4, root: 7 })}
<text class="c-id" x="176" y="22">prekeyRoot</text>
<rect class="hot" x="12" y="150" width="8" height="8"/><text x="26" y="158">this week's key and its path</text>
<rect class="sib" x="12" y="166" width="8" height="8"/><text x="26" y="174">the proof: 9 hashes, 288 B</text>
<text x="12" y="194">512 leaves, depth 9; 16 drawn</text>`,
  204,
);

const FIG_THREE = fig(
  "Three keys feed one root key",
  `<path class="flow c-id" d="M64 40H200V88H236"/><path class="flow c-pub" d="M64 95H236"/><path class="flow c-pub" d="M64 150H200V102H236"/>
<rect class="c-id" x="24" y="24" width="40" height="32"/><rect class="c-pub" x="24" y="79" width="40" height="32"/><rect class="c-pub" x="24" y="134" width="40" height="32"/>
<text class="c-id" x="74" y="30">identity</text><text class="c-pub" x="74" y="85">this week</text><text class="c-pub" x="74" y="172">one-time</text>
${cell(256, 95, 20, "pulse c-root")}${cell(256, 95, 10, "hot c-root")}
<text class="c-root" x="244" y="134">root</text>`,
);

const FIG_TURNS = fig(
  "Keys replaced at each turn of the conversation",
  `<path d="M24 60H296M24 130H296" class="rail"/>
<path d="M60 60L130 130L200 60L270 130"/>
${cell(60, 60, 10, "lit4 c-root")}${cell(130, 130, 10, "lit4 d1 c-root")}${cell(200, 60, 10, "lit4 d2 c-root")}${cell(270, 130, 10, "lit4 d3 c-root")}
<text x="24" y="44">you</text><text x="24" y="158">them</text>
<g class="ticks"><rect x="82" y="56" width="8" height="8"/><rect x="98" y="56" width="8" height="8"/><rect x="152" y="126" width="8" height="8"/><rect x="168" y="126" width="8" height="8"/><rect x="222" y="56" width="8" height="8"/><rect x="238" y="56" width="8" height="8"/></g>`,
);

const FIG_CHAIN = fig(
  "A chain key moves forward one step per message, and each step gives a key that is used once",
  `<path class="flow c-root" d="M68 51H104M148 51H184M228 51H264"/><path d="M46 64V110M126 64V110M206 64V110"/>
<rect class="c-root" x="24" y="38" width="44" height="26"/><rect class="c-root" x="104" y="38" width="44" height="26"/><rect class="c-root" x="184" y="38" width="44" height="26"/>
<text class="w" x="36" y="55">ck</text><text class="w" x="114" y="55">ck′</text><text class="w" x="192" y="55">ck″</text><text x="270" y="55">…</text>
${cell(46, 120, 10, "lit4 c-msg")}${cell(126, 120, 10, "lit4 d1 c-msg")}${cell(206, 120, 10, "lit4 d2 c-msg")}
<text class="c-root" x="24" y="28">chain key</text><text class="c-msg" x="24" y="158">message keys: one each, used once</text>`,
);

const FIG_HEAL = fig(
  "A step mixes the old root with a fresh shared secret into a new root",
  `<path class="flow c-root" d="M88 54H200V88H232"/><path class="flow c-pub" d="M88 136H200V102H232"/>
<rect class="c-root" x="24" y="38" width="64" height="32"/><rect class="c-pub" x="24" y="120" width="64" height="32"/>
<text class="w" x="40" y="58">root</text><text class="w" x="46" y="140">ss</text>
<text class="c-pub" x="24" y="170">ss: from a fresh encapsulation</text>
${cell(254, 95, 20, "pulse c-root")}${cell(254, 95, 10, "hot c-root")}
<text class="c-root" x="240" y="134">root′</text>`,
);

const FIG_PROOF = fig(
  "Opening a conversation: an init, a challenge back, and a proof",
  `<path d="M30 22V172M290 22V172" class="rail"/>
<text x="18" y="14">you</text><text x="270" y="14">them</text>
<path class="flow c-pub" d="M30 50H282"/><text class="c-pub" x="283" y="53.5">&gt;</text><text class="c-pub" x="44" y="42">init: three ciphertexts</text>
<path class="flow c-id" d="M290 98H38"/><text class="c-id" x="31" y="101.5">&lt;</text><text class="c-id" x="44" y="90">challenge: one, to your key</text>
<path class="flow c-id" d="M30 146H282"/><text class="c-id" x="283" y="149.5">&gt;</text><text class="c-id" x="44" y="138">proof: tied to this init</text>`,
);

/* Devices, for the figures about who holds what. */
const phoneAt = (x, y) => `<rect x="${x}" y="${y}" width="28" height="48"/><path d="M${x + 10} ${y + 41}h8"/>`;
const serverAt = (x, y) =>
  `<rect x="${x}" y="${y}" width="36" height="15"/><rect x="${x}" y="${y + 19}" width="36" height="15"/>` +
  `<path d="M${x + 6} ${y + 7.5}h6M${x + 6} ${y + 26.5}h6"/>`;

const FIG_RELAY = fig(
  "A sealed message goes from your phone through the server to their phone; only the phones hold a key",
  `<path class="rail" d="M58 64H142M178 64H262"/>
${phoneAt(30, 40)}${serverAt(142, 47)}${phoneAt(262, 40)}
<rect class="hot fly" x="62" y="58" width="16" height="12"/>
<text x="34" y="108">you</text><text x="142" y="108">server</text><text x="262" y="108">them</text>
<text class="g" x="34" y="126">key</text><text x="142" y="126">no key</text><text class="g" x="262" y="126">key</text>
<text x="30" y="164">it passes on what it cannot open</text>`,
);

const FIG_HARVEST = fig(
  "Traffic recorded today and attacked later: a classical key exchange opens, HQC-256 is built to stay closed",
  `<text x="20" y="22">recorded today</text><text x="150" y="22">a quantum computer, later</text>
<text x="20" y="50">classical exchange</text>
<rect class="hot" x="20" y="58" width="16" height="12"/><path class="flow" d="M46 64H252"/><rect class="broken" x="262" y="58" width="16" height="12"/>
<text class="c-bad" x="244" y="88">opened</text>
<text x="20" y="116">HQC-256</text>
<rect class="hot" x="20" y="124" width="16" height="12"/><path class="flow" d="M46 130H252"/><rect class="hot" x="262" y="124" width="16" height="12"/>
<text class="g" x="184" y="154">built to stay closed</text>`,
);

const boxAt = (x, y, w, label, cls) =>
  `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="30"/><text class="w" x="${x + 9}" y="${y + 19}">${label}</text>`;

const FIG_REPO = fig(
  "The repository's folders, coloured by licence: six under AGPL-3.0, the two app folders under PolyForm Strict",
  `${boxAt(16, 16, 80, "core/", "ag")}${boxAt(104, 16, 100, "native/hqc/", "ag")}${boxAt(212, 16, 92, "services/", "ag")}
${boxAt(16, 54, 80, "infra/", "ag")}${boxAt(104, 54, 100, "apps/site/", "ag")}${boxAt(212, 54, 92, "docs/", "ag")}
${boxAt(16, 102, 140, "apps/apple/", "pf")}${boxAt(164, 102, 140, "apps/kotlin/", "pf")}
<rect class="ag" x="16" y="150" width="8" height="8"/><text x="30" y="158">AGPL-3.0: open source</text>
<rect class="pf" x="16" y="168" width="8" height="8"/><text x="30" y="176">PolyForm Strict: read and build</text>`,
);

const FIG_CORE = fig(
  "One Rust core feeds the iPhone app, the Android app and the server",
  `<path class="flow" d="M112 95H156V39H200"/><path class="flow" d="M112 95H200"/><path class="flow" d="M112 95H156V151H200"/>
<rect class="hot" x="16" y="78" width="96" height="34"/><text class="ink" x="28" y="99">core/  Rust</text>
${boxAt(200, 24, 104, "iPhone, iPad", "")}${boxAt(200, 80, 104, "Android", "")}${boxAt(200, 136, 104, "server", "")}`,
);

const typed = (y, text, delay, cls = "w") =>
  `<text class="${cls} ty" x="16" y="${y}" style="animation-delay:${delay}s">${text}</text>`;
const FIG_BUILD = fig(
  "A terminal: clone the repository, enter the pinned environment, run the build and its tests",
  `${typed(34, "$ git clone github.com/HQChat/HQCHAT", 0)}
${typed(62, "$ cd HQCHAT &amp;&amp; nix develop", 2.2)}
${typed(90, "$ bash apps/apple/verify.sh", 4.4)}
${typed(124, "builds, suites, UI tests: passed", 7, "g")}
${typed(158, "then run the app you built", 9.5, "")}`,
);

/** A two-column list drawn as a figure: a name, and what is true of it. The first row is Frncaa's. */
const listFig = (label, rows) =>
  fig(
    label,
    `<rect class="ag" x="10" y="12" width="300" height="26"/>${rows
      .map(
        ([name, value, cls], i) =>
          `<text class="${i === 0 ? "w" : ""}" x="20" y="${30 + i * 27}">${name}</text>` +
          `<text class="${cls ?? ""}" x="118" y="${30 + i * 27}">${value}</text>`,
      )
      .join("")}`,
  );

const FIG_SIGNUP = listFig("What each messenger asks for at sign-up; Frncaa asks for a username", [
  ["Frncaa", "a username", "g"],
  ["SimpleX", "nothing"],
  ["iMessage", "an Apple Account"],
  ["Signal", "a phone number"],
  ["WhatsApp", "a phone number"],
  ["Telegram", "a phone number"],
]);

const FIG_PQ = listFig("Post-quantum key agreement in each messenger; Frncaa uses HQC-256 alone", [
  ["Frncaa", "HQC-256 alone", "g"],
  ["Signal", "hybrid"],
  ["iMessage", "hybrid"],
  ["SimpleX", "hybrid"],
  ["WhatsApp", "not announced"],
  ["Telegram", "no"],
]);

const mark = (x, y, has, label) =>
  `<rect class="${has ? "hot" : "no"}" x="${x}" y="${y - 9}" width="10" height="10"/><text class="${has ? "w" : ""}" x="${x + 18}" y="${y}">${label}</text>`;
const FIG_HAS = fig(
  "What Frncaa has and what it does not: one-to-one chats, photos and your own server; no groups, calls or audit",
  `<text x="20" y="26">it has</text><text x="172" y="26">it does not</text>
<path class="rule" d="M20 36H300"/>
${mark(20, 66, true, "one-to-one chats")}${mark(172, 66, false, "group chats")}
${mark(20, 102, true, "photos, videos")}${mark(172, 102, false, "calls")}
${mark(20, 138, true, "your own server")}${mark(172, 138, false, "an outside audit")}`,
);

/* ── The wire view: every frame of one exchange, between the two phones ──────
 * The front page's "tail -f". Each entry is one frame as the spec lays it out:
 * its direction, its kind, its size, and its parts in order, marked as header
 * (readable by the server, authenticated), public key material, or sealed.
 * /live.js plays the entries one at a time and sends a packet across the lane
 * for each; without it they are all listed, which is the same content.
 */
const FRAME_PART = { h: "header: the server reads it", id: "identity", pub: "public key material", enc: "sealed" };
/** The colour a frame travels in: what most of it is. */
const FRAME_HUE = { init: "pub", challenge: "pub", proof: "id", receipt: "enc", msg: "enc", "msg + step": "pub" };
const FRAMES = [
  {
    dir: "out",
    kind: "init",
    size: "58 kB",
    weight: 5,
    key: "root",
    parts: [
      ["h", "header 96 B"],
      ["id", "your record 7,277 B"],
      ["pub", `ctId ${HQC_CT}`],
      ["pub", `ctMt ${HQC_CT}`],
      ["pub", `ctOt ${HQC_CT}`],
      ["pub", `rk ${HQC_PK}`],
      ["enc", "text, padded to 256 B"],
    ],
    note:
      "Three encapsulations open the conversation: to their identity key, to week 14 of their 512 weekly keys, " +
      "and to a one-time key. Your phone checked that weekly key against their id first.",
    tree: true,
  },
  {
    dir: "in",
    kind: "challenge",
    size: "14.5 kB",
    weight: 4,
    key: "id",
    parts: [
      ["h", "HQCH header 102 B"],
      ["pub", `ciphertext ${HQC_CT}`],
    ],
    note: "Their phone asks yours to prove it holds your identity key, before it trusts the init.",
  },
  {
    dir: "out",
    kind: "proof",
    size: "134 B",
    weight: 1,
    key: "id",
    parts: [
      ["h", "HQCH header 102 B"],
      ["id", "proof 32 B"],
    ],
    note: "Bound to this exact init, so it cannot vouch for a forged one.",
  },
  {
    dir: "in",
    kind: "receipt",
    size: "130 B",
    weight: 1,
    key: "msg",
    parts: [
      ["h", "header"],
      ["enc", "iv 12 B"],
      ["enc", "tag 16 B"],
    ],
    note: "Delivered. A receipt is sealed like a message, with nothing inside.",
  },
  {
    dir: "out",
    kind: "msg",
    size: "390 B",
    weight: 2,
    key: "msg",
    parts: [
      ["h", "header"],
      ["enc", "iv 12 B"],
      ["enc", "tag 16 B"],
      ["enc", "text, padded to 256 B"],
    ],
    note: 'mk = HKDF(ck, "hqchat/v2/msg"). One key, one message.',
  },
  {
    dir: "in",
    kind: "msg + step",
    size: "22 kB",
    weight: 4,
    key: "root",
    parts: [
      ["h", "header"],
      ["pub", `rk ${HQC_PK}`],
      ["pub", `kemCt ${HQC_CT}`],
      ["enc", "text, padded to 256 B"],
    ],
    note:
      'Their turn to step: a new key pair and a fresh encapsulation, about 21.7 kB more. root′ = HKDF(root ‖ ss, "hqchat/v2/root"), ' +
      "and keys copied from their phone before the step open nothing after it.",
  },
  {
    dir: "out",
    kind: "receipt",
    size: "130 B",
    weight: 1,
    key: "msg",
    parts: [
      ["h", "header"],
      ["enc", "iv 12 B"],
      ["enc", "tag 16 B"],
    ],
    note: "Sealed with the first key of the new chain.",
  },
];

const frameBar = (parts) =>
  `<div class="fbar">${parts.map(([cls, label]) => `<i class="${cls}">${label}</i>`).join("")}</div>`;
const FRAME_LEGEND = `<p class="fleg">${Object.entries(FRAME_PART)
  .map(([cls, label]) => `<span><i class="${cls}"></i>${label}</span>`)
  .join("")}</p>`;
const MINI_TREE = `<svg class="pv mini" viewBox="0 0 120 54" role="img" aria-label="Week 14's key and its path to the root of their id">${tree(
  3,
  5,
  { x0: 4, x1: 116, y0: 8, y1: 46, leaf: 6, dot: 3, root: 4 },
)}</svg>`;

const frameItem = (
  frame,
) => `<li class="c-${FRAME_HUE[frame.kind]}" data-fly="${frame.dir} s${frame.weight} c-${FRAME_HUE[frame.kind]}${frame.key ? ` k-${frame.key}` : ""}">
          <div class="fl"><span class="dir">${frame.dir === "out" ? "→" : "←"}</span><b>${frame.kind}</b><span class="sz">${frame.size}</span></div>
          ${frameBar(frame.parts)}
          <div class="fnote">${frame.tree ? MINI_TREE : ""}<small>${frame.note}</small></div>
        </li>`;
/** The three frames a reader of the wire format wants side by side: a message, one that steps, and an init. */
const FRAME_SHEET = `<div class="trace sheet"><ol class="frames">${["msg", "msg + step", "init"]
  .map((kind) => frameItem(FRAMES.find((frame) => frame.kind === kind)))
  .join("")}</ol>${FRAME_LEGEND}</div>`;

const keyChips = `<span class="keys"><i class="kc id">id</i><i class="kc root">root</i><i class="kc ck">chain</i><i class="kc mk">msg</i></span>`;
const WIRE_VIEW = `<div class="trace" id="trace">
      <p class="trace-bar"><span><b>frncaa</b>:<i>~/wire</i>$ tail -f</span><span>a replay, nobody's traffic</span></p>
      <div class="lane">
        <div class="node"><i class="dev ph"></i><b>your phone</b>${keyChips}</div>
        <div class="node"><i class="dev sv"></i><b>server</b><small>no key</small></div>
        <div class="node"><i class="dev ph"></i><b>their phone</b>${keyChips}</div>
        <i class="pkt"></i>
      </div>
      <div class="ctl">
        <button type="button" data-go="-1" aria-label="previous frame">‹</button>
        <button type="button" data-go="0" aria-label="pause or play the replay"><span class="pz">pause</span><span class="pl">play</span></button>
        <button type="button" data-go="1" aria-label="next frame">›</button>
        <span class="dots">${FRAMES.map(() => "<i></i>").join("")}</span>
      </div>
      <ol class="frames">
        ${FRAMES.map(frameItem).join("\n        ")}
      </ol>
      ${FRAME_LEGEND}
      <p class="trace-wire"><span>on the wire</span><code data-wire>9f 3a c1 07 e2 5b 88 d4 16 a9 3c f0 72 0e b5 41 dd 68 2a 97 c3 1f 84 e6 5d 0b</code></p>
    </div>`;

/** Where the mark of the visitor's own system goes, once a request says which system that is. */
const OS_SLOT = "<!--os-->";

/**
 * The two things a visitor does first: get the app for the device in hand, or
 * read the code. /download picks the store, and the button carries the mark of
 * the system it picked for: Apple's, Android's, or none when it is neither.
 */
const FIRST_CAPS = `<a class="cap go" href="/download" rel="nofollow" aria-label="download Frncaa for this device">${OS_SLOT}download</a>
      <a class="cap" href="${ORG_URL}">${brand("github")}source code</a>`;

/** The facts a visitor wants before reading anything, as a strip. */
const HUD = `<dl class="hud">
      <div><dt>key agreement</dt><dd>HQC-256</dd></div>
      <div><dt>messages</dt><dd>AES-256-GCM</dd></div>
      <div><dt>sign-up</dt><dd>a username</dd></div>
      <div><dt>price</dt><dd>free</dd></div>
    </dl>`;

/** The download panel, for the foot of a page a visitor reads. */
const getBand = () => `
<section class="final" id="get">
  <h2>Get Frncaa</h2>
  <p class="lede">On the App Store today. Android is next.</p>
  ${downloadBlock()}
</section>`;

const HOME_LD = ld({
  "@graph": [
    {
      "@type": "WebPage",
      "@id": `${SITE_ORIGIN}/#page`,
      url: `${SITE_ORIGIN}/`,
      name: "Frncaa",
      inLanguage: "en",
      dateModified: CHANGED.get("/"),
      isPartOf: { "@id": WEBSITE_ID },
      about: { "@id": APP_ID },
    },
    {
      "@type": "WebSite",
      "@id": WEBSITE_ID,
      url: `${SITE_ORIGIN}/`,
      name: "Frncaa",
      alternateName: ["frncaa", FORMER_NAME],
      description: "An open-source, post-quantum end-to-end encrypted messenger with no phone number.",
      inLanguage: "en",
      publisher: { "@id": AUTHOR_ID },
    },
    {
      "@type": "Person",
      "@id": AUTHOR_ID,
      name: "Martin Rougeron",
      url: `${SITE_ORIGIN}/`,
      sameAs: [AUTHOR_URL, ORG_URL],
    },
    {
      "@type": "MobileApplication",
      "@id": APP_ID,
      name: "Frncaa",
      alternateName: ["frncaa", FORMER_NAME],
      description:
        "A free, open-source messenger for private one-to-one conversations: end-to-end " +
        "encrypted with post-quantum HQC-256 key agreement, and no phone number or email address.",
      applicationCategory: "SocialNetworkingApplication",
      applicationSubCategory: "Encrypted messenger",
      keywords:
        "post-quantum messenger, quantum-resistant encryption, end-to-end encrypted chat, private messaging, " +
        "no phone number, open source, HQC-256, forward secrecy",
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
      name: "Frncaa source code",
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
      { "@type": "ListItem", position: 1, name: "Frncaa", item: `${SITE_ORIGIN}/` },
      { "@type": "ListItem", position: 2, name, item: url },
    ],
  });

/**
 * The page itself, for a search engine or a language model that weighs how
 * fresh a page is: what it is called, what it says, and the day it last changed.
 */
const pageLd = (name, url, desc, day) =>
  ld({
    "@type": "WebPage",
    "@id": `${url}#page`,
    url,
    name,
    description: desc,
    inLanguage: "en",
    dateModified: day,
    isPartOf: { "@type": "WebSite", "@id": WEBSITE_ID, name: "Frncaa", url: `${SITE_ORIGIN}/` },
    author: { "@type": "Person", "@id": AUTHOR_ID, name: "Martin Rougeron", url: `${SITE_ORIGIN}/` },
  });

/**
 * Every page's head and frame.
 *
 * `path` does double duty: it is the segment the prompt draws in the bar and
 * the URL the canonical points at, so the two cannot drift apart.
 *
 * `title` is the whole <title> when it names Frncaa, and gets the name after it
 * when it does not. `desc` is per page and required: one description reused
 * across pages tells a crawler they are duplicates. `data` is the page's own
 * structured data, after the breadcrumb every indexable sub-page carries.
 *
 * The prompt is put over the page's <h1> here, so every page wears it and none
 * has to remember to.
 */
const shell = ({ title, path, desc, indexable = true, data = "" }, inner) => {
  const url = `${SITE_ORIGIN}/${path}`;
  const full = title.includes("Frncaa") ? title : `${title} · Frncaa`;
  const day = CHANGED.get(`/${path}`);
  const structured =
    path === "" ? HOME_LD : indexable ? crumbsLd(title, url) + (day ? pageLd(full, url, desc, day) : "") + data : "";
  // The legal pages already say when they were last updated, under their heading.
  const dated = day && !inner.includes(">last updated:") ? stamp(day) : "";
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
}<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preload" href="/fonts/inter.woff2" as="font" type="font/woff2" crossorigin>
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#070809">
<meta name="apple-itunes-app" content="app-id=${APP_STORE_ID}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Frncaa">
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
</head><body${path === "" ? ' class="home"' : ""}><a class="skip" href="#main">skip to the page</a>${bar(path)}<main class="wrap" id="main">${inner.replace("<h1>", `${kicker(path)}<h1>`)}${dated}${FOOTER}${path === "" ? LIVE_TAG : ""}</main></body></html>`;
};

const FOOTER = `<footer>
  <nav aria-label="site">
    <div>${LOGO}<p>A free, independent messenger. Post-quantum encrypted, with no phone number.</p></div>
    <div><b>frncaa</b><a href="/security">security</a><a href="/compare">compare</a><a href="/post-quantum-messaging">post-quantum messaging</a><a href="/faq">faq</a><a href="${DOWNLOAD_URL}">app store</a></div>
    <div><b>the code</b><a href="${ORG_URL}">github</a><a href="/open-source">open source</a><a href="/security#protocol">the protocol</a></div>
    <div><b>the project</b><a href="/donate">donate</a><a href="${SUPPORTERS_URL}">supporters</a><a href="/support">support</a></div>
  </nav>
  <p class="legal"><a href="/privacy">privacy policy</a><a href="/terms">terms of service</a><a href="/eula">end-user licence agreement (EULA)</a><a href="${REPORT_PATH}">report abuse</a><a href="/legal">legal notice</a><a href="/law-enforcement">requests from authorities</a></p>
  <p>The server and the cryptographic core are open source under AGPL-3.0; the apps' source is
  published to be read and built.</p>
  <p><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
</footer>`;

/**
 * The donate control. A plain cross-document form POST to the server's
 * /donate/checkout (CHECKOUT_URL): this site's own domain has no server
 * behind it, and the CSP's form-action names the server for that reason.
 *
 * There are no inputs. Stripe collects everything at checkout, including the
 * optional name for the supporters page, so nothing anyone types about
 * themselves passes through our server
 * (services/server/src/server/donate.ts).
 */
const DONATE_FORM = `<form method="POST" action="${CHECKOUT_URL}">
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
/**
 * What an app that carries messages between strangers owes whoever installs it,
 * said where they install it: the licence they accept, what is collected, and
 * where to report abuse. Each is named in full, so nobody has to guess a link.
 */
const LEGAL_LINE = `<p class="note legal">before you install: the <a href="/eula">end-user licence agreement (EULA)</a>, the <a href="/privacy">privacy policy</a>, and how to <a href="${REPORT_PATH}">report abuse</a>.</p>`;

const downloadBlock = () => `<ul class="group get">
  <li><h3>iPhone and iPad</h3><p>Free on the App Store, for iOS ${APP_MIN_IOS} or later. Every feature is in it and
    there is nothing to buy inside it.</p>
    <a class="cap go" href="${DOWNLOAD_URL}">get Frncaa on the app store</a></li>
  <li><h3>Android</h3><p>Coming to Google Play, for Android ${ANDROID_MIN} or later. It talks to the same people
    as the iPhone app.</p>
    <span class="cap off">coming soon</span></li>
  <li><h3>Mac, Windows and Linux</h3><p>Not released. The Mac app is in the repository and builds from source;
    there is no web version.</p>
    <a class="cap" href="/open-source">build it from source</a></li>
</ul>
${LEGAL_LINE}`;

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
   QoS-1 session — up to 1000 messages, for seven days offline — and nothing
   else does; there is no message table anywhere.</pre>`;

/* ── shared prose blocks, used on / and on /security ───────────────────────── */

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
  algorithm still leaves a classical one standing. frncaa does not have that fallback.</p>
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
        1000 messages, kept while you have been offline for under seven days.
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
/**
 * The front page's one script. It draws the field behind the hero (WebGL: rings
 * of bits that shift like the rows of a quasi-cyclic code) and plays the trace
 * in the "wire" section line by line. It requests nothing and stores nothing:
 * the policy lets a page reach this host only, and test/live.test.mjs reads the
 * script for anything that would request at all. Without it the page is whole: the ground stays as it is
 * and the trace is printed in full.
 */
const LIVE_TAG = '<script src="/live.js" defer></script>';
const LIVE_JS = String.raw`/* frncaa.com /live.js: the moving parts of the front page. It draws; it
   requests nothing, stores nothing and reads nothing about the visitor. */
(function () {
  "use strict";
  /* This file runs twice: in the page, and in a worker the page starts to draw the field. */
  var inPage = typeof document !== "undefined";

  /* ── the field: a tunnel of bit rings, each one shifting like a row of a quasi-cyclic code ── */
  var RINGS = 52, CELLS = 72, GAP = 0.25;
  var VERT = [
    "attribute vec4 a;",
    "uniform float t,dpr,aspect,side,up,zoom,lo,hi;",
    "uniform vec2 tilt;",
    "varying vec4 c; varying float f;",
    "float h(float x){return fract(sin(x*127.1)*43758.5453);}",
    "void main(){",
    " float k=a.x,i=a.y,hk=h(k+3.7);",
    /* Each ring turns a whole number of cells at a time, like a row of the code being shifted. */
    " float dir=hk<0.5?-1.0:1.0;",
    " float u=t*(0.14+0.18*h(k*1.9))+hk*7.0;",
    " float sh=(floor(u)+smoothstep(0.72,1.0,fract(u)))*dir*(1.0+floor(h(k*5.3)*3.0));",
    " float th=6.2831853*(i+sh)/" + CELLS + ".0;",
    /* The rings come towards the eye and start again at the far end. */
    " float len=" + RINGS + ".0*" + GAP + ";",
    " float d=0.55+mod(k*" + GAP + "-t*0.22,len);",
    " vec2 bend=vec2(sin(d*0.21+t*0.11),cos(d*0.16+t*0.08))*0.045*d;",
    " vec3 p=vec3(cos(th)+bend.x,sin(th)+bend.y,-d);",
    " float ry=tilt.x,rx=tilt.y;",
    " p=vec3(p.x*cos(ry)+p.z*sin(ry),p.y,-p.x*sin(ry)+p.z*cos(ry));",
    " p=vec3(p.x,p.y*cos(rx)-p.z*sin(rx),p.y*sin(rx)+p.z*cos(rx));",
    " float w=zoom/-p.z;",
    " vec2 s=vec2(p.x*w/aspect+side,p.y*w+up);",
    " gl_Position=vec4(s,0.0,1.0);",
    " float depth=clamp(d/len,0.0,1.0);",
    " float al=mix(1.0,0.3,depth)*(a.z>0.5?1.0:0.55);",
    " al*=smoothstep(0.55,1.3,d)*smoothstep(1.0,0.86,depth);",
    " vec3 col=vec3(0.93,0.95,0.97);",
    " if(a.w>1.5)col=vec3(0.67,0.46,1.0);else if(a.w>0.5)col=vec3(0.11,0.88,0.48);",
    " if(a.w>0.5)al=min(1.0,al*2.0*(0.7+0.3*sin(t*2.2+k*1.3+i)));",
    " al*=mix(lo,hi,smoothstep(-0.12,0.5,s.x));",
    " gl_PointSize=dpr*clamp(7.3*zoom/d,1.5,13.0);",
    " c=vec4(col*al,al); f=max(a.z,step(0.5,a.w));",
    "}"
  ].join("\n");
  var FRAG = [
    "precision mediump float;",
    "varying vec4 c; varying float f;",
    "void main(){",
    " vec2 q=abs(gl_PointCoord-0.5); float d=max(q.x,q.y);",
    " float m=f>0.5?step(d,0.4):step(d,0.4)*step(0.24,d);",
    " gl_FragColor=c*m;",
    "}"
  ].join("\n");

  /* The field draws on the canvas it is given and is told the rest: its size, the tilt, whether
     anyone is looking. It reads nothing from the page, so it can run in a worker. */
  function field(canvas, still) {
    var gl = canvas.getContext("webgl", { alpha: true, antialias: false, powerPreference: "low-power" });
    if (!gl) return null;
    function shader(type, src) {
      var s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      gl.attachShader(prog, s);
    }
    var prog = gl.createProgram();
    shader(gl.VERTEX_SHADER, VERT);
    shader(gl.FRAGMENT_SHADER, FRAG);
    gl.linkProgram(prog);
    /* Asking whether the program linked makes the caller wait for the compiler. Where the browser
       can say when it is done, ask that instead, a frame at a time. */
    var par = gl.getExtension("KHR_parallel_shader_compile");
    function linked() {
      if (par && !gl.getProgramParameter(prog, par.COMPLETION_STATUS_KHR)) return requestAnimationFrame(linked);
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) run();
    }
    requestAnimationFrame(linked);

    var U = {}, size = null, ready = false, tx = 0, ty = 0, cx = 0, cy = 0, seen = true, raf = 0;
    function run() {
    gl.useProgram(prog);
    /* One point per cell: ring, cell, bit, colour. The bits come from a fixed seed, so the picture is the same for everyone. */
    var seed = 0x9e3779b9;
    function rnd() {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    }
    var data = new Float32Array(RINGS * CELLS * 4), n = 0;
    for (var k = 0; k < RINGS; k++) {
      for (var i = 0; i < CELLS; i++) {
        var r = rnd();
        data[n++] = k;
        data[n++] = i;
        data[n++] = rnd() < 0.5 ? 1 : 0;
        data[n++] = r > 0.99 ? 2 : r > 0.955 ? 1 : 0;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    var loc = gl.getAttribLocation(prog, "a");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 0, 0);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.clearColor(0, 0, 0, 0);
    ["t", "dpr", "aspect", "side", "up", "zoom", "lo", "hi", "tilt"].forEach(function (name) {
      U[name] = gl.getUniformLocation(prog, name);
    });

    ready = true;
    fit();
    wake();
    }
    function fit() {
      if (!ready || !size) return;
      var w = size[0], h = size[1], dpr = size[2], wide = w >= 900;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform1f(U.dpr, dpr);
      gl.uniform1f(U.aspect, w / h);
      /* Beside the words on a wide screen; behind them, dimmed by the page, on a narrow one. */
      gl.uniform1f(U.side, wide ? 0.46 : 0.5);
      gl.uniform1f(U.up, wide ? 0.16 : 0.52);
      gl.uniform1f(U.zoom, wide ? 1.3 : 0.6);
      gl.uniform1f(U.lo, wide ? 0.1 : 0.4);
      gl.uniform1f(U.hi, wide ? 1 : 0.4);
      /* With motion turned down, one frame and no more. */
      if (still) draw(41000);
      else if (!raf) draw(performance.now());
    }
    function draw(ms) {
      cx += (tx - cx) * 0.05;
      cy += (ty - cy) * 0.05;
      gl.uniform1f(U.t, ms / 1000);
      gl.uniform2f(U.tilt, cx, cy);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.POINTS, 0, RINGS * CELLS);
    }
    function loop(ms) {
      draw(ms);
      raf = seen ? requestAnimationFrame(loop) : 0;
    }
    function wake() {
      if (ready && !raf && !still && seen) raf = requestAnimationFrame(loop);
    }
    return {
      fit: function (w, h, dpr) { size = [w, h, dpr]; fit(); },
      tilt: function (x, y) { tx = x; ty = y; },
      look: function (on) { seen = on; wake(); }
    };
  }

  /* In the worker: say whether this browser can draw WebGL here (asked on a scratch canvas,
     before the page hands over the real one, which it could not take back), then draw. */
  if (!inPage) {
    var drawn = null;
    self.onmessage = function (e) {
      var m = e.data, ok = false;
      if (m === "can") {
        try {
          var g = new OffscreenCanvas(1, 1).getContext("webgl");
          ok = !!g && typeof requestAnimationFrame === "function";
          if (g && g.getExtension("WEBGL_lose_context")) g.getExtension("WEBGL_lose_context").loseContext();
        } catch (x) {}
        self.postMessage(ok);
      } else if (m.canvas) drawn = field(m.canvas, m.still);
      else if (drawn) drawn[m[0]](m[1], m[2], m[3]);
    };
    return;
  }
  var still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* In the page: start the field in a worker where the browser allows, so that building the
     picture never holds the page; draw it here where it does not. Either way the page only
     measures the canvas and passes on what the visitor does. */
  function start(canvas) {
    var tell = null, shown = true, w = null;
    function size() {
      tell("fit", canvas.clientWidth, canvas.clientHeight, Math.min(window.devicePixelRatio || 1, 2));
    }
    function look() { tell("look", shown && !document.hidden); }
    function wire() {
      size();
      canvas.className = "on";
      window.addEventListener("resize", size);
      if (still) return;
      window.addEventListener("pointermove", function (e) {
        tell("tilt", (e.clientX / window.innerWidth - 0.5) * 0.12, (e.clientY / window.innerHeight - 0.5) * -0.08);
      }, { passive: true });
      document.addEventListener("visibilitychange", look);
      if ("IntersectionObserver" in window) {
        new IntersectionObserver(function (entries) {
          shown = entries[0].isIntersecting;
          look();
        }).observe(canvas);
      }
    }
    function here() {
      var f = field(canvas, still);
      if (!f) return;
      tell = function (name, a, b, c) { f[name](a, b, c); };
      wire();
    }
    try {
      if (canvas.transferControlToOffscreen) w = new Worker("/live.js");
    } catch (x) {}
    if (!w) return here();
    w.onerror = function () { if (!tell) here(); };
    w.onmessage = function (e) {
      if (tell) return;
      if (!e.data) { w.terminate(); return here(); }
      var off = canvas.transferControlToOffscreen();
      w.postMessage({ canvas: off, still: still }, [off]);
      tell = function (name, a, b, c) { w.postMessage([name, a, b, c]); };
      wire();
    };
    w.postMessage("can");
  }

  /* ── the wire view: open one frame at a time, and send its packet across ── */
  function hex(count) {
    var bytes = new Uint8Array(count), out = [];
    window.crypto.getRandomValues(bytes);
    for (var i = 0; i < count; i++) out.push((bytes[i] < 16 ? "0" : "") + bytes[i].toString(16));
    return out.join(" ");
  }
  /* Seven seconds a frame: long enough to read its parts. A reader can hold it and step. */
  var FRAME_MS = 7000, LAST_MS = 11000;
  function trace(root) {
    var lane = root.querySelector(".lane");
    var frames = root.querySelectorAll(".frames li");
    var dots = root.querySelectorAll(".dots i");
    var wire = root.querySelector("[data-wire]");
    var at = -1, shown = false, held = false, timer = 0;
    function mark(el, k) {
      if (!el) return;
      el.classList.toggle("was", k < at);
      el.classList.toggle("on", k === at);
    }
    function show(n) {
      at = (n + frames.length) % frames.length;
      for (var k = 0; k < frames.length; k++) { mark(frames[k], k); mark(dots[k], k); }
      /* Dropping the class and reading the width starts the packet's flight again. */
      lane.className = "lane";
      void lane.offsetWidth;
      lane.className = "lane " + frames[at].getAttribute("data-fly");
    }
    function wait() {
      clearTimeout(timer);
      timer = 0;
      if (!shown || held) return;
      if (at < 0) show(0);
      timer = setTimeout(function () { show(at + 1); wait(); }, at === frames.length - 1 ? LAST_MS : FRAME_MS);
    }
    root.addEventListener("click", function (event) {
      var button = event.target.closest("[data-go]");
      if (!button) return;
      var go = Number(button.getAttribute("data-go"));
      /* Stepping by hand holds the replay, so the frame stays until the reader moves on. */
      held = go ? true : !held;
      if (go) show(at + go);
      root.classList.toggle("held", held);
      wait();
    });
    root.classList.add("run");
    setInterval(function () {
      if (shown && !held && wire && !document.hidden) wire.textContent = hex(26);
    }, 260);
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) {
        shown = entries[0].isIntersecting;
        wait();
      }, { threshold: 0.2 }).observe(root);
    } else { shown = true; wait(); }
  }

  var canvas = document.getElementById("field");
  if (canvas) start(canvas);
  var log = document.getElementById("trace");
  if (log && !still) trace(log);
})();`;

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
 * Questions and answers, written once: /faq prints all of them and builds its
 * structured data from them, and the home page prints the ones marked `home`.
 * Answers are markup; `plain` strips it for the structured data.
 */
const FAQ = [
  {
    title: "The basics",
    items: [
      {
        q: "What is Frncaa?",
        a: `Frncaa, said “Franca” and called ${FORMER_NAME} until December 2026, is a free messaging app for private one-to-one conversations. Messages, photos and
        videos are end-to-end encrypted, the keys are agreed with HQC-256, a post-quantum algorithm,
        and you sign up with a username instead of a phone number. The server and the cryptographic
        core are open source.`,
      },
      {
        q: "Is Frncaa free?",
        home: true,
        a: `Yes. Every feature is free for everyone: there are no ads, no in-app purchases and no paid
        tier. The servers cost ${COSTS_TOTAL} and are paid for by voluntary
        <a href="/donate">donations</a>, which unlock nothing.`,
      },
      {
        q: "Who makes Frncaa?",
        a: `Frncaa is built and run by one independent developer, Martin Rougeron. There is no company,
        no investor and no advertiser behind it.`,
      },
      {
        q: "Which devices does Frncaa run on?",
        a: `iPhone and iPad today, free on the <a href="${DOWNLOAD_URL}">App Store</a>, for iOS
        ${APP_MIN_IOS} or later. An Android app is coming to Google Play. The Mac app builds from the
        source but is not released, and there is no web version.`,
      },
      {
        q: "Do I need a phone number or an email address?",
        home: true,
        a: `No. You choose a username and your phone creates a key pair; that is the whole account.
        Frncaa never asks for a phone number, an email address or your contacts list.`,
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
        designed to resist that. Frncaa uses one, HQC-256, for every key exchange. The page on
        <a href="/post-quantum-messaging">post-quantum messaging</a> explains it at length.`,
      },
      {
        q: "What is HQC-256?",
        a: `HQC is a key-encapsulation mechanism built on error-correcting codes. NIST selected it for
        standardisation in March 2025, as a second post-quantum key-encapsulation mechanism alongside
        ML-KEM. Frncaa uses its strongest parameter set, HQC-256 (NIST security level 5), to agree on
        keys, and AES-256-GCM to encrypt the messages themselves.`,
      },
      {
        q: "Is Frncaa's encryption a hybrid of classical and post-quantum algorithms?",
        a: `No, it is not a hybrid. Many products combine a post-quantum algorithm with a classical one,
        so that a flaw in the newer algorithm still leaves the older one standing. Frncaa's message
        layer uses HQC-256 alone: if HQC were broken, the message layer would be too. We say so
        plainly so you can weigh it.`,
      },
      {
        q: "Can Frncaa read my messages?",
        home: true,
        a: `No. Messages are encrypted on your device and only the other person's device holds the key
        that opens them; the server relays ciphertext it cannot read. The one exception is yours to
        make: when you report a message, your copy of that one message is sent with the report.`,
      },
      {
        q: "What can the Frncaa server see?",
        a: `Your username and public key, who your contacts are, and when and how much data moves. It
        does not see what you write, your private keys, a phone number or an email address. The
        <a href="/security#server">security page</a> has the whole list.`,
      },
      {
        q: "Has Frncaa been independently audited?",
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
        q: "Is Frncaa open source?",
        a: `The server, the cryptographic core and the infrastructure are open source under AGPL-3.0,
        and everything is in <a href="${ORG_URL}">one public GitHub repository</a>. The apps' source
        is published there too, under a licence (PolyForm Strict) that lets anyone read, build and
        check them but not redistribute them. The <a href="/open-source">open source page</a> has the
        details.`,
      },
      {
        q: "Can I run my own Frncaa server?",
        a: `Yes. The server is AGPL-3.0, and the app can join a server you run: enter its address as
        the home server when you create a profile. The app does not need rebuilding.`,
      },
    ],
  },
  {
    title: "Features",
    items: [
      {
        q: "Does Frncaa have group chats or calls?",
        a: `No. Frncaa does one-to-one text, photos and videos. There are no group chats, no voice or
        video calls and no voice notes. If you need those today, another messenger is a better fit;
        the <a href="/compare">comparison</a> says which.`,
      },
      {
        q: "How do photos and videos work in Frncaa?",
        a: `They are encrypted on your device before they are uploaded. Nothing a contact sends is
        downloaded until you switch on photos or videos for that contact, each file is opened in a
        sandbox, and a check that runs only on your device blurs what it rates sensitive.`,
      },
      {
        q: "What is @helper, and does Frncaa use AI?",
        a: `Every new account starts with one contact, @helper, an account run by the project that
        answers questions about the app. It replies with AI (Claude Haiku, by Anthropic) only after
        you send it <code>/ai on</code>; from then on, the text you send in that one chat goes to
        Anthropic to write the reply. Your other chats, your contacts and your keys never reach it,
        and <code>/ai off</code> stops it.`,
      },
      {
        q: "Does Frncaa show read receipts or typing indicators?",
        a: `No. You see whether a message was sent and delivered. Nobody sees whether you have read
        theirs or whether you are typing.`,
      },
    ],
  },
  {
    title: "Your account and the project",
    items: [
      {
        q: "How do I delete my Frncaa account?",
        a: `In the app: settings, then account, then delete my account. It removes the account from
        the server and from your device, and it cannot be undone.`,
      },
      {
        q: "How is Frncaa funded?",
        a: `By <a href="/donate">donations</a> made on this site. A donation unlocks nothing; it helps
        pay a server bill that is published line by line.`,
      },
      {
        q: "How does Frncaa compare with Signal?",
        a: `Signal has group chats, calls, years of independent review and a hybrid post-quantum
        protocol, and it needs a phone number to register. Frncaa needs only a username and lets you
        run your own server, but it is younger, much smaller, unaudited and limited to one-to-one
        conversations. The <a href="/compare">comparison page</a> has the full table.`,
      },
    ],
  },
];

const HOME_FAQ = FAQ.flatMap((group) => group.items).filter((item) => item.home);

const homePage = shell(
  {
    title: "Frncaa · open-source post-quantum messenger, no phone number",
    path: "",
    desc:
      "Frncaa is a free, open-source messenger for iPhone and iPad. End-to-end encrypted with " +
      "post-quantum HQC-256, no phone number, no ads. Android is coming.",
  },
  `
<section class="hero">
  <canvas id="field" aria-hidden="true"></canvas>
  <div class="hero-copy">
    <h1>The open-source messenger with <em>post-quantum encryption</em> and <em>no phone number</em></h1>
    <p class="lede">Frncaa is a free app for private one-to-one conversations. Messages, photos and
    videos are end-to-end encrypted, you sign up with a username and nothing else, and all of the
    code is on GitHub.</p>
    <div class="caps">
      ${FIRST_CAPS}
    </div>
    <p class="note">free, for iPhone and iPad with iOS ${APP_MIN_IOS} or later. android is coming to
    google play.</p>
    ${LEGAL_LINE}
    ${ONLINE_SLOT}
    ${HUD}
  </div>
</section>

${block(
  "wire",
  "What leaves your phone",
  `
  <div class="wire">
    ${shot("conversation", "A Frncaa conversation: messages marked delivered, and a notice that a photo is not downloaded until you allow it.")}
    ${WIRE_VIEW}
  </div>
  <p class="more"><a href="/security#protocol">the whole protocol, byte by byte</a></p>`,
  "On the left, what you see. On the right, every frame that crosses between the two phones to make it " +
    "happen, with the protocol's real names and sizes.",
)}

${block(
  "about",
  "What Frncaa is",
  `
  <div class="grid">
    <div>
      <p>Frncaa is a messenger for conversations that should stay between two people. There is
      no phone number to hand over, no address book to upload and no profile to fill in: you
      pick a username, your phone makes a key pair, and that key is your identity. In the words
      people search with, it is a secure, end-to-end encrypted chat app for private messaging
      without a phone number or an email address.</p>
      <p>It is built and run by one independent developer, Martin Rougeron, with no company, no
      investor and no advertiser behind it. It started as a question: can a whole messenger,
      from the key exchange up to the apps, be built on post-quantum cryptography alone and be
      published for anyone to check? This is the answer so far, and it is a working app that
      people use.</p>
      <p>It is small on purpose. Frncaa does one-to-one conversations and tries to do them
      carefully. If you need group chats or calls today, it is not the right app yet, and
      <a href="/compare">the comparison</a> says so.</p>
    </div>
    <dl class="facts">
      <div><dt>price</dt><dd>Free. No ads, nothing to buy.</dd></div>
      <div><dt>sign-up</dt><dd>A username. No phone number, no email.</dd></div>
      <div><dt>encryption</dt><dd>End to end, with HQC-256 and AES-256-GCM.</dd></div>
      <div><dt>code</dt><dd>Public, <a href="${ORG_URL}">on GitHub</a>.</dd></div>
      <div><dt>runs on</dt><dd>iPhone and iPad. Android is coming.</dd></div>
      <div><dt>made by</dt><dd>Martin Rougeron, independent.</dd></div>
    </dl>
  </div>`,
  "A private messenger you can check, from one independent developer.",
)}

${block(
  "features",
  "What the app does",
  `
  <ul class="feats">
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
  <p class="aside">not in the app: no group chats, no calls and no voice notes. no web version.
  notifications say only "new message".</p>`,
  "One-to-one conversations, done carefully.",
)}

${block(
  "promises",
  "Three promises",
  `
  <ul class="vows">
    <li><h3>Frncaa stays free</h3>
      <p>Every feature, for everyone. No ads, no in-app purchases and no paid tier, now or
      later. Donations pay the server bill and unlock nothing.</p></li>
    <li><h3>No phone number, no email, no tracking</h3>
      <p>We will never ask for a phone number or an email address to use Frncaa. The app and
      this site carry no analytics and no advertising trackers, and we will never sell your
      data or pass it to advertisers. Two things reach another company only when you switch
      them on yourself: crash reports, and your chat with @helper once you turn on its AI
      replies.</p></li>
    <li><h3>The code stays public</h3>
      <p>The apps' source stays published, and the server stays open source under AGPL-3.0. If
      we ever let you down, you can read exactly what changed and run your own server
      instead.</p></li>
  </ul>
  <p class="aside">promised on ${PROMISED}.</p>`,
  "Features change. These do not, and they are written down so you can hold us to them.",
)}

${block(
  "protection",
  "How it protects you",
  `
  <div class="grid shot">
    <div class="solo">
      ${shot("contact", "A contact's screen in Frncaa: verify a safety number, rotate keys, reset a session, and allow or refuse photos from that person.")}
    </div>
    <div>
      <ul class="points">
        <li><h3>Only the two of you hold the keys</h3>
          <p>Messages are encrypted on your device with AES-256-GCM and opened on the other
          person's. The server passes along ciphertext it has no key for.</p></li>
        <li><h3>Post-quantum from the first message</h3>
          <p>Keys are agreed with HQC-256, an algorithm NIST selected for standardisation, so a
          recording of today's traffic is not something a future quantum computer can open. That
          is post-quantum encryption, also called quantum-resistant or quantum-safe encryption.
          The keys keep changing as you talk, which limits what one stolen key can reveal.</p></li>
        <li><h3>The server knows little, and we say what</h3>
          <p>It sees your username, who your contacts are, and when data moves. It never sees
          what you write.</p></li>
      </ul>
      <div class="card warn"><span class="lbl">what you should know first</span>
        <ul class="bare">
          <li>There has been no independent audit yet.</li>
          <li>The encryption is HQC-256 alone, not a hybrid with an older algorithm.</li>
          <li>Lose your phone and the account is gone: there is no recovery.</li>
        </ul>
      </div>
      <p class="more"><a href="/security">how Frncaa protects your messages</a> ·
      <a href="/security#limits">all the limits</a></p>
    </div>
  </div>`,
  "Encrypted on your phone, opened on theirs, and nowhere in between.",
)}

${block(
  "protocol",
  "How a conversation is keyed",
  `
  ${HUES}
  ${figs(
    figure(
      FIG_THREE,
      "Three keys open a conversation",
      "Your phone encapsulates to their identity key, to this week's key and to a one-time key when the server has one left. The secrets are hashed into the first one you share.",
    ),
    figure(
      FIG_TURNS,
      "New keys at every turn",
      "As the conversation goes back and forth, each side makes a new HQC key pair and the keys move on. Earlier messages stay closed, and a stolen key stops working after the next exchange.",
    ),
    figure(
      FIG_TREE,
      "512 weekly keys, fixed on day one",
      "HQC cannot sign, so nothing could vouch for a key later. Your id commits to ten years of weekly keys up front. A key comes with the hashes that tie it to that root, so the server can only hand out the one that was promised.",
    ),
  )}
  <p class="more"><a href="/security#hqc">how HQC works, in pictures</a> · <a href="/security#protocol">the protocol in full</a> · <a href="${ORG_URL}/tree/main/formal">the formal models</a></p>`,
  "In a conversation, every key agreement is an HQC-256 encapsulation. There is no Diffie-Hellman to fall back on, " +
    "so each of these had to be built another way.",
)}

${block(
  "open-source",
  "Open source, on GitHub",
  `
  <div class="grid even">
    <div>
      <p>The server and the Rust core that does the encryption are open source under AGPL-3.0:
      use them, change them, run your own.</p>
      <p>The apps' source is published so anyone can read it, build it and compare it with what
      we say; its licence does not allow redistributing the apps.</p>
      <p>For an encrypted messenger that is the point of open source: the end-to-end encryption
      is code you can read, and the server is one you can self-host.</p>
      <div class="caps"><a class="cap" href="${ORG_URL}">HQChat/HQCHAT on github</a></div>
      <p class="more"><a href="/open-source">what is in the repository, and its licences</a></p>
    </div>
    <div class="scroll term"><pre><b>$</b> git clone ${ORG_URL}
<b>$</b> ls HQCHAT
<u>apps/</u>      <s>the iPhone, iPad, Mac and Android apps</s>
<u>core/</u>      <s>the Rust core that does the encryption</s>
<u>services/</u>  <s>the server</s>
<u>infra/</u>     <s>what it runs on</s>
<u>formal/</u>    <s>machine-checked models of the protocol</s>
<u>docs/</u>      <s>how it is built, and why</s></pre></div>
  </div>`,
  "All of Frncaa is in one public repository, so a claim on this page is a claim you can check against the code.",
)}

${block(
  "questions",
  "Common questions",
  `
  <div class="qa">
  ${HOME_FAQ.map((item) => `<div><h3>${item.q}</h3><p>${item.a}</p></div>`).join("\n  ")}
  </div>
  <p class="more"><a href="/faq">all the questions</a></p>`,
)}

${block(
  "costs",
  "What it costs, and who pays",
  `
  <div class="grid">
    <div>
      <p><strong>A donation unlocks nothing.</strong> Give only if you want Frncaa to exist; the
      bill it pays is listed here, line by line.</p>
      ${DONATE_FORM}
      ${donateNote()}
      <p class="more"><a href="/donate">why Frncaa asks for donations</a></p>
    </div>
    <div class="card">
      <span class="lbl">the monthly bill</span>
      ${COST_MAP}
      <p class="note">${COSTS_TOTAL}, and roughly fixed: more people cost capacity, not money.</p>
    </div>
  </div>`,
  "Frncaa has no revenue, because everything that could earn it would cost you your privacy. It runs on donations.",
)}

<section class="final" id="get">
  <h2>Get Frncaa</h2>
  <p class="lede">On the App Store today. Android is next.</p>
  ${downloadBlock()}
</section>
`,
);

/* ── /security ───────────────────────────────────────────────────────────────
 * The plain-language account of what protects a message, for someone deciding
 * whether to trust the app, and then the same subject for someone who wants the
 * byte layout: the protocol write-up is the page's last part. The table of what
 * the server holds and the list of limits are in the first part, once.
 */
const securityPageOf = (protocol) =>
  shell(
    {
      title: "Frncaa security: post-quantum end-to-end encryption",
      path: "security",
      desc:
        "What Frncaa encrypts and how: end-to-end encryption with post-quantum HQC-256 and " +
        "AES-256-GCM, what the server can see, and the limits you should know.",
    },
    `<div class="doc">
  <h1>How Frncaa protects your messages</h1>
  <p class="lede">The short version: only you and the person you are talking to can read what
  you send. This page says how, what the server can still see, and where the protection stops.
  It ends with <a href="#protocol">the protocol in full</a>, byte by byte.</p>
</div>

${figs(
  figure(
    FIG_RELAY,
    "Sealed on your phone, opened on theirs",
    'The server in the middle passes a message on and holds no key that opens it. <a href="#server">What it can still see</a> is listed below.',
  ),
  figure(
    FIG_HARVEST,
    "Recorded today, attacked later",
    "Traffic saved now can wait for a quantum computer, and a classical key exchange opens then. Every key agreement in a conversation here is HQC-256, which is built so that it does not.",
  ),
  figure(
    FIG_TURNS,
    "Keys that do not stay",
    "Each side replaces its keys as the conversation goes back and forth, so a key taken from a phone stops working after the next exchange.",
  ),
)}

${block(
  "end-to-end",
  "Encrypted on your device, opened on theirs",
  `
  <p>Frncaa is end-to-end encrypted (E2EE) by default, in every conversation, with nothing to
  switch on. Every message, photo and video is encrypted on your device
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
  <p>Post-quantum cryptography, also called quantum-resistant or quantum-safe cryptography, is
  the answer: mathematics that neither today's computers nor a quantum computer is known to
  break. Frncaa agrees on every key with <strong>HQC-256</strong>, a post-quantum
  key-encapsulation mechanism (KEM) from code-based cryptography, built on error-correcting codes. NIST selected HQC for
  standardisation in March 2025, and Frncaa uses its strongest parameter set.</p>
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
  <strong>post-compromise security</strong>: a conversation heals after a key has leaked.
  Cryptographers call this design a double ratchet; Frncaa's is a post-quantum ratchet, turned
  by HQC-256 where others use Diffie-Hellman.</p>`,
)}

${block(
  "identity",
  "Your identity is a key, not an account",
  `
  <p>There is no password, phone number or email address behind a Frncaa account. Your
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
  <p>Everything above describes code you can read. <a href="#protocol">The protocol in full</a>,
  just below, has the handshake, the ratchet and the wire format in detail, and the
  <a href="${ORG_URL}">repository</a> has the code itself.</p>
  <p>Found a security problem? Report it privately through a
  <a href="${ORG_URL}/security/advisories/new">GitHub security advisory</a>, or by email to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. Research done in good faith is
  welcome.</p>`,
)}
${protocol}${getBand()}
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
    title: "Frncaa: open-source encrypted messenger on GitHub",
    path: "open-source",
    desc:
      "All of Frncaa's code is in one public GitHub repository: an AGPL-3.0 server and Rust " +
      "core you can run yourself, and app source you can read and build.",
    data: ld({
      "@type": "SoftwareSourceCode",
      name: "Frncaa",
      description: "The Frncaa messenger: apps, server, cryptographic core and infrastructure.",
      codeRepository: ORG_URL,
      url: `${SITE_ORIGIN}/open-source`,
      license: "https://www.gnu.org/licenses/agpl-3.0.html",
      programmingLanguage: ["Rust", "Swift", "Kotlin", "TypeScript"],
      author: { "@type": "Person", name: "Martin Rougeron" },
    }),
  },
  `<div class="doc">
  <h1>Frncaa is open source, in one public repository</h1>
  <p class="lede">A private messenger asks for trust it cannot earn with words. So all of the
  code is public: the apps, the server, the cryptography and the infrastructure.</p>
  <p class="lede">That makes Frncaa an open-source encrypted messenger in the plain sense: the
  post-quantum end-to-end encryption is Rust code you can read on GitHub, the apps build from
  source, and the server is free software you can self-host.</p>
  <div class="caps">
    <a class="cap go" href="${ORG_URL}">HQChat/HQCHAT on github</a>
    <a class="cap" href="${ORG_URL}/issues">report an issue</a>
  </div>
</div>

${figs(
  figure(
    FIG_REPO,
    "One repository, two licences",
    "The server, the Rust core, the HQC wrapper, the infrastructure, this site and the docs are AGPL-3.0, which is open source. The two app folders are PolyForm Strict: anyone can read and build them.",
  ),
  figure(
    FIG_CORE,
    "The same core everywhere",
    "The protocol and HQC-256 live in one Rust core. Every app and the server run that same code.",
  ),
  figure(
    FIG_BUILD,
    "Build it and run your own",
    "A store build cannot be tied to the source yet. If that matters to you, build the app from the repository; one environment pins every tool.",
  ),
)}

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
    this project can receive. The <a href="/security#protocol">protocol write-up</a> is the place to start.</li>
    <li><strong>Report what you find.</strong> Bugs go to
    <a href="${ORG_URL}/issues">GitHub issues</a>; security problems go to a private
    <a href="${ORG_URL}/security/advisories/new">security advisory</a>.</li>
    <li><strong>Star the repository</strong> if you want others to find it.</li>
  </ul>`,
)}${getBand()}
`,
);

/* ── /compare ────────────────────────────────────────────────────────────────
 * Frncaa beside the messengers people already use.
 *
 * The page exists to help someone choose, including when the answer is another
 * app, so every row where Frncaa is weaker is in the table. What it says of
 * other products is what their own publishers say of them; COMPARED is the
 * month it was last checked, and the page asks for corrections.
 */
const COMPARED = "December 2026";

const comparePage = shell(
  {
    title: "Frncaa vs Signal, WhatsApp, Telegram, iMessage and SimpleX",
    path: "compare",
    desc:
      "Frncaa next to Signal, WhatsApp, Telegram, iMessage and SimpleX: " +
      "sign-up, encryption, post-quantum protection, open source, and where Frncaa is weaker.",
  },
  `<div class="doc">
  <h1>Frncaa compared with other messengers</h1>
  <p class="lede">This page is here to help you choose, including when the right choice is not
  Frncaa. For many people it will not be: it is young, small and one-to-one only.</p>
  <p class="lede">If you are looking for a Signal alternative or a WhatsApp alternative, these
  are the things worth weighing in any secure messaging app: sign-up without a phone number,
  end-to-end encryption by default, post-quantum key exchange, and open-source code.</p>
</div>

${figs(
  figure(
    FIG_SIGNUP,
    "What you hand over to start",
    "Frncaa asks for a username and nothing else: no phone number, no email, no address book.",
  ),
  figure(
    FIG_PQ,
    "Post-quantum, and not a hybrid",
    'Frncaa uses HQC-256 alone. Signal, iMessage and SimpleX pair a post-quantum algorithm with a classical one, which is the more cautious design. <a href="/post-quantum-messaging">What post-quantum means in a messenger</a>.',
  ),
  figure(
    FIG_HAS,
    "What is missing",
    "No group chats, no calls and no independent audit. If you need any of them, another messenger on this page is the better choice.",
  ),
)}

${block(
  "table",
  "Side by side",
  `${scroll(`<table class="cmp">
<thead><tr><th></th><th>Frncaa</th><th>Signal</th><th>WhatsApp</th><th>Telegram</th><th>iMessage</th><th>SimpleX</th></tr></thead>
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
    <li><strong>You need group chats, calls or voice notes.</strong> Frncaa has none of them.
    Signal and SimpleX have all three and are open source.</li>
    <li><strong>You need software that outside experts have examined.</strong> Frncaa has had no
    independent audit. Signal's protocol is the most studied in the field.</li>
    <li><strong>You want a hybrid of old and new cryptography.</strong> Signal, iMessage and
    SimpleX pair a post-quantum algorithm with a classical one. Frncaa relies on HQC-256
    alone, which is a deliberate bet and a real risk.</li>
    <li><strong>Your contacts will not install another app.</strong> A messenger is only useful
    where your people are, and Frncaa's network is small.</li>
    <li><strong>You need several devices or a desktop app.</strong> A Frncaa identity lives on
    one phone.</li>
  </ul>`,
)}

${block(
  "here",
  "When Frncaa may suit you",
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
    <a class="cap go" href="${DOWNLOAD_URL}">get Frncaa on the app store</a>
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
    title: "Frncaa FAQ: privacy, encryption and open source",
    path: "faq",
    desc:
      "Answers about Frncaa: is it free, do you need a phone number, what post-quantum " +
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
  <h1>Frncaa questions and answers</h1>
  <p class="lede">Short answers about Frncaa, the post-quantum encrypted messenger: privacy,
  end-to-end encryption, the open-source code, and what the app does and does not do. Where a
  subject has its own page, the answer links to it.</p>
  ${HUD}
  ${FAQ.map(
    (group) =>
      `<h2>${group.title}</h2>\n  ${group.items.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  ")}`,
  ).join("\n  ")}
  <h2>Something else?</h2>
  <p>Write to <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>, or see
  <a href="/support">support</a>.</p>
  <div class="caps">
    ${FIRST_CAPS}
  </div>
  ${LEGAL_LINE}
</div>`,
);

/* ── /post-quantum-messaging ─────────────────────────────────────────────────
 * The subject, not the product: what post-quantum cryptography changes in a
 * messenger, for someone who searched for the term and has never heard of
 * Frncaa. Frncaa comes in as the example, and where it is the less cautious
 * design the page says so. What it says of other messengers is what /compare
 * says, and no more.
 */
const PQ_QA = [
  {
    q: "What is a post-quantum messenger?",
    a: `A messenger whose key agreement uses post-quantum cryptography (PQC): algorithms chosen so
    that a quantum computer gives an attacker no shortcut. The messages themselves are still
    encrypted with a symmetric cipher such as AES-256, which a quantum computer does not break.`,
  },
  {
    q: "What does PQC stand for?",
    a: `Post-quantum cryptography. It is ordinary software that runs on today's phones and servers.
    The name says what it is built to withstand, not what it runs on.`,
  },
  {
    q: "Is post-quantum encryption the same as quantum encryption?",
    a: `No. Quantum key distribution sends keys with quantum hardware over dedicated links.
    Post-quantum cryptography needs no special hardware: it replaces the mathematics inside the
    key exchange, and an app update delivers it.`,
  },
  {
    q: "Do I need a post-quantum messenger today?",
    a: `It depends on how long what you write has to stay private. Nobody has shown a quantum
    computer that breaks today's key exchanges, and nobody can say when one will exist. Encrypted
    traffic recorded now can be kept until then, so the question is whether a message from this
    year would still matter on that day.`,
  },
  {
    q: "Is Frncaa quantum-safe?",
    a: `Every key agreement in Frncaa is HQC-256, a post-quantum algorithm that NIST selected for
    standardisation in March 2025. “Quantum-safe” and “quantum-resistant” name that design goal.
    They are not a proof, and no algorithm of this kind has one. Frncaa has also had no
    independent security audit yet.`,
  },
  {
    q: "Does post-quantum encryption make a messenger heavier?",
    a: `Yes, mostly at the start. In Frncaa the first message of a conversation is about 58 kB,
    because it carries post-quantum keys and ciphertexts. An ordinary message after that is 390
    bytes, and a message that also renews the keys is about 22 kB.`,
  },
];

const pqPage = shell(
  {
    title: "Post-quantum messaging (PQC) explained",
    path: "post-quantum-messaging",
    desc:
      "What post-quantum cryptography (PQC) changes in a messenger: harvest now, decrypt later, " +
      "ML-KEM and HQC, hybrid or not, and which messaging apps use it.",
    data: ld({
      "@type": "FAQPage",
      mainEntity: PQ_QA.map((item) => ({
        "@type": "Question",
        name: item.q,
        acceptedAnswer: { "@type": "Answer", text: plain(item.a) },
      })),
    }),
  },
  `<div class="doc">
  <h1>Post-quantum messaging, explained</h1>
  <p class="lede">A post-quantum messenger agrees on its keys with post-quantum cryptography
  (PQC): mathematics chosen so that a quantum computer gives an attacker no shortcut. This page
  explains why that matters for messages sent today, what changes inside the app, and which
  messengers have it.</p>
  <p class="lede">It is written by the author of Frncaa, a post-quantum messenger, so it also
  says where Frncaa sits among the others, including where it is the less cautious choice. People
  look for this under several names: a PQC messenger, a quantum-resistant messaging app,
  quantum-safe chat. They mean the same thing.</p>
</div>

${figs(
  figure(
    FIG_HARVEST,
    "Recorded today, attacked later",
    "Traffic saved now can wait for a quantum computer. A classical key exchange opens then; a post-quantum one is built so that it does not.",
  ),
  figure(
    FIG_PQ,
    "Who has it",
    "Frncaa uses HQC-256 alone. Signal, iMessage and SimpleX pair a post-quantum algorithm with a classical one.",
  ),
  figure(
    FIG_TURNS,
    "Not only the first message",
    "A conversation agrees on new keys as it goes. In Frncaa every one of those agreements is HQC-256 too.",
  ),
)}

${block(
  "why",
  "Why it matters before quantum computers exist",
  `
  <p>Almost every messenger starts a conversation with a key exchange built on elliptic curves
  or RSA. A large quantum computer running Shor's algorithm would solve the problems those rest
  on, and recover the keys.</p>
  <p>No such computer has been shown in public, and nobody can say when one will be. But
  encrypted traffic can be copied today and kept. Whoever holds a copy only has to wait, which
  is why this is called “harvest now, decrypt later”: the attack starts before the computer
  exists.</p>
  <p>So the question is not whether a quantum computer exists today. It is whether what you
  write this year should still be private on the day one does.</p>
  <p>The cipher that encrypts the messages themselves is not the weak part. Against a symmetric
  cipher a quantum computer gains far less, which is why AES-256 stays in post-quantum designs,
  Frncaa's included.</p>`,
)}

${block(
  "how",
  "What changes inside a messenger",
  `
  <p>One part changes: how the two phones agree on a secret. The classical way is a
  Diffie-Hellman exchange. The post-quantum way is a key-encapsulation mechanism, or KEM. One
  side publishes a public key; the other uses it to produce a ciphertext and a shared secret;
  only the holder of the private key can get the same secret back out of the ciphertext.</p>
  <p>Everything after that works as before. The shared secret feeds a key derivation, and
  messages are encrypted with a symmetric cipher.</p>
  <p>Three things follow for the design.</p>
  <ul>
    <li><strong>Keys and ciphertexts are larger.</strong> The table below gives the sizes. A
    messenger carries them in its first message and stores them on its server.</li>
    <li><strong>A KEM does not sign.</strong> Showing who a key belongs to needs something else:
    a post-quantum signature, or, as in Frncaa, an id that is a hash of the keys themselves, so
    that a swapped key gives a different id.</li>
    <li><strong>The first message is not enough.</strong> A good messenger agrees on new keys
    throughout a conversation, so that a stolen key stops being useful. If those later
    agreements are classical, so is the protection they give. A post-quantum messenger renews
    its keys with post-quantum cryptography as well.</li>
  </ul>
  ${scroll(`<table>
<thead><tr><th></th><th>One side publishes</th><th>The other sends back</th><th>Built on</th></tr></thead>
<tbody>
<tr><th scope="row">X25519, classical</th><td>32 bytes</td><td>32 bytes</td><td>elliptic curves</td></tr>
<tr><th scope="row">ML-KEM-768</th><td>1,184 bytes</td><td>1,088 bytes</td><td>lattices</td></tr>
<tr><th scope="row">ML-KEM-1024</th><td>1,568 bytes</td><td>1,568 bytes</td><td>lattices</td></tr>
<tr><th scope="row">HQC-256, in Frncaa</th><td>7,237 bytes</td><td>14,421 bytes</td><td>error-correcting codes</td></tr>
</tbody></table>`)}
  <p class="note">sizes from each algorithm's specification.</p>`,
)}

${block(
  "algorithms",
  "The algorithms: ML-KEM and HQC",
  `
  <p>NIST, the United States standards body, has run a public process to choose post-quantum
  algorithms since 2016. Two key-encapsulation mechanisms came out of it.</p>
  <ul>
    <li><strong>ML-KEM</strong>, once called Kyber, was published as the standard FIPS 203 in
    August 2024. It is built on lattices, and it is what most deployed systems use.</li>
    <li><strong>HQC</strong> was selected in March 2025 as a second mechanism. It is built on
    error-correcting codes: different mathematics, so that a discovery against lattices would
    not leave nothing standing.</li>
  </ul>
  <p>Frncaa uses HQC at its strongest parameter set, HQC-256 (NIST security level 5), for every
  key agreement. HQC has had less use in the field than ML-KEM, and its keys are larger. Neither
  algorithm is proven unbreakable; each rests on a kind of problem that has been studied for
  decades.</p>`,
)}

${block(
  "hybrid",
  "Hybrid, or post-quantum only",
  `
  <p>Most messengers that have added post-quantum cryptography run it beside a classical
  exchange and mix the two secrets, so that an attacker has to break both. It is the cautious
  design while the newer algorithms are young. Signal, iMessage and SimpleX use it.</p>
  <p>Frncaa is post-quantum only, on purpose. Its key agreement is HQC-256 with no classical
  algorithm beside it: one mechanism to implement from its specification, to test and to
  explain, instead of two.</p>
  <p>The cost is plain. There is nothing underneath: if HQC were broken, Frncaa's message layer
  would be too. If you want the hybrid design, Signal has it, and it has been studied far more
  than Frncaa.</p>`,
)}

${block(
  "who",
  "Which messengers are post-quantum",
  `
  ${scroll(`<table>
<thead><tr><th></th><th>Post-quantum key agreement</th></tr></thead>
<tbody>
<tr><th scope="row">Frncaa</th><td>yes, HQC-256 alone</td></tr>
<tr><th scope="row">Signal</th><td>yes, hybrid</td></tr>
<tr><th scope="row">iMessage</th><td>yes, hybrid</td></tr>
<tr><th scope="row">SimpleX</th><td>yes, hybrid</td></tr>
<tr><th scope="row">WhatsApp</th><td>not announced</td></tr>
<tr><th scope="row">Telegram</th><td>no</td></tr>
</tbody></table>`)}
  <p class="note">as we understand each product in ${COMPARED}, from what its own publisher
  says. <a href="/compare">the full comparison</a> covers sign-up, source code, groups, calls and
  audits. a correction is welcome at <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>`,
)}

${block(
  "limits",
  "What post-quantum does not fix",
  `
  <p>“Post-quantum” describes one property of the key exchange. It says nothing about the
  rest.</p>
  <ul>
    <li><strong>Who you are talking to.</strong> A key exchange protects a conversation with
    whoever holds the other key. In Frncaa the first contact is taken on trust unless you
    compare safety numbers.</li>
    <li><strong>What the server sees.</strong> Encryption hides content. Frncaa's server still
    sees usernames, who talks to whom, and when and how much.</li>
    <li><strong>The phone itself.</strong> Messages are readable on the two devices. Malware, or
    someone holding the unlocked phone, reads them there.</li>
    <li><strong>The quality of the code.</strong> A strong algorithm can be implemented badly.
    Frncaa has had no independent security audit; its code is public so that it can be
    checked.</li>
  </ul>
  <p>The <a href="/security#limits">security page</a> lists Frncaa's limits in full, and
  <a href="/security#protocol">the protocol</a> is written out byte by byte.</p>`,
)}

${block(
  "questions",
  "Questions",
  PQ_QA.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  ") +
    `
  <div class="caps">
    <a class="cap go" href="${DOWNLOAD_URL}">get Frncaa on the app store</a>
    <a class="cap" href="/security">how Frncaa protects you</a>
    <a class="cap" href="/open-source">read the code</a>
  </div>`,
)}
`,
);

/* ── /llms.txt ───────────────────────────────────────────────────────────────
 * The site for a language model: what Frncaa is, the facts an answer about it
 * should get right (including the unflattering ones), and where each subject is
 * written up. Markdown, as the llms.txt convention asks. It states nothing the
 * pages do not.
 */
const LLMS_TXT = `# Frncaa

> Frncaa (said "Franca"; called hqChat until December 2026, and still listed under that name on the App Store) is a free, open-source messenger for private one-to-one conversations. Messages, photos and videos are end-to-end encrypted with post-quantum HQC-256 key agreement and AES-256-GCM. An account is a username and a key pair on the device: no phone number, no email address. It is built and run by one independent developer, Martin Rougeron, and funded by donations.

## Key facts

- Platforms: iPhone and iPad (iOS ${APP_MIN_IOS} or later), free on the App Store as "${APP_STORE_NAME}". An Android app is coming to Google Play. No web version; no released desktop app.
- Price: free. No ads, no in-app purchases, no paid tier. Donations unlock nothing.
- Sign-up: a username only. No phone number, no email address, no contact upload.
- Encryption: end-to-end. Key agreement is HQC-256 (a post-quantum key-encapsulation mechanism selected by NIST for standardisation in March 2025), messages are AES-256-GCM, with a ratchet for forward secrecy and post-compromise security.
- Also described as: a post-quantum (quantum-resistant, quantum-safe) messenger; an end-to-end encrypted (E2EE) chat app; private messaging without a phone number; an open-source secure messaging app.
- Not a hybrid: the message layer uses HQC-256 alone, with no classical algorithm beside it.
- Features: one-to-one text, photos and videos; safety numbers and QR code verification; Face ID or passcode lock; block and report; an optional @helper account whose AI replies (Claude Haiku, by Anthropic) are off until the user turns them on.
- Not available: group chats, voice and video calls, voice notes, read receipts, several devices per account.
- The server can see usernames, public keys, the contact graph, and the timing and size of traffic. It cannot read message content.
- Open source: the server, the Rust cryptographic core and the infrastructure are AGPL-3.0. The apps' source is public under PolyForm Strict 1.0.0 (read and build; no redistribution). Self-hosting the server is supported.
- Limits: no independent security audit; no account recovery if the device is lost; first contact is trust-on-first-use unless the safety number is verified.

## Pages

- [Home](${SITE_ORIGIN}/): what Frncaa is, what the app does, and the project's three promises
- [Security](${SITE_ORIGIN}/security): how messages are protected, what the server sees, and the limits
- [The protocol](${SITE_ORIGIN}/security#protocol): the handshake, the ratchet and the wire format in detail
- [Open source](${SITE_ORIGIN}/open-source): the repository, the licences, building the app, running a server
- [Comparison](${SITE_ORIGIN}/compare): Frncaa beside Signal, WhatsApp, Telegram, iMessage and SimpleX
- [Post-quantum messaging](${SITE_ORIGIN}/post-quantum-messaging): what post-quantum cryptography (PQC) changes in a messenger, the algorithms, hybrid or not, and which messengers use it
- [Questions and answers](${SITE_ORIGIN}/faq)
- [Donate](${SITE_ORIGIN}/donate): what it costs to run, and who pays
- [Privacy policy](${SITE_ORIGIN}/privacy)
- [Support](${SITE_ORIGIN}/support)
- [Report abuse](${SITE_ORIGIN}${REPORT_PATH}): a form to report an account, for people who cannot report from the app

## Source and downloads

- [GitHub repository](${ORG_URL})
- [App Store listing](${DOWNLOAD_URL})

## Optional

- [The site's questions and answers in one text file](${SITE_ORIGIN}/llms-full.txt)
`;

/**
 * The same file, then every question the site answers, as plain text: for a
 * model that will read one document and not follow links. Built from the
 * arrays the pages are built from, so it cannot say something they do not.
 */
const qaText = (items) => items.map((item) => `### ${item.q}\n\n${plain(item.a)}`).join("\n\n");
const LLMS_FULL_TXT = `${LLMS_TXT}
${FAQ.map((group) => `## ${group.title}\n\n${qaText(group.items)}`).join("\n\n")}

## Post-quantum messaging

${qaText(PQ_QA)}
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

/* The long version, as the last part of /security: the same subject without the shortening. */
const PROTOCOL = `
${sec(
  "cat crypto/README <em># the long version</em>",
  `
  <h2 id="protocol">The protocol in full</h2>
  <p class="lede ui">Everything above, without the shortening: what it is built from, the
  handshake, the ratchet and the wire format, including the parts that are unresolved.</p>
  ${HUES}`,
)}

${sec(
  "cat crypto/primitives",
  `
  <h2>what it is built from</h2>
  ${PRIMITIVES_TABLE}
  <h3 id="hqc">HQC-256 in three pictures</h3>
  <p>HQC is a code-based scheme. Breaking it means decoding a random quasi-cyclic code with no
  hint about where the errors are. The drawings use rows of 30 bits and a toy code; the real
  rows are ${HQC_N} bits long.</p>
  ${figs(
    figure(
      FIG_HQC_KEY,
      "A key is two sparse secrets under a scramble",
      `The private key is two rows, x and y, that are almost all zeros: ${HQC_KEY_ONES} ones in ${HQC_N} bits each. The public key is a random row h and s = x + h·y. Multiplying by y adds up copies of h, each turned by a different amount, which is what the rings on the front page are doing. Getting x and y back out of s is the hard problem.`,
    ),
    figure(
      FIG_HQC_SEAL,
      "Sealing buries a codeword in noise",
      `The sender spreads 32 random bytes over a codeword of ${HQC_CODE_BITS} bits, then adds noise made from the public key and three sparse rows of its own, ${HQC_SEAL_ONES} ones each. The result, v, looks random. It travels with u and a salt: ${HQC_CT} in all.`,
    ),
    figure(
      FIG_HQC_OPEN,
      "Opening subtracts, then corrects",
      "Only the holder of y can subtract u·y from v. What is left is the codeword with a large share of its bits wrong, though well under half, and the code has enough redundancy to put them right: Reed-Muller blocks inside a Reed-Solomon code. Both sides hash the result into the same 32-byte secret.",
    ),
  )}
  <p class="note">hqc-256, from the pinned reference implementation: rows of ${HQC_N} bits;
  ${HQC_KEY_ONES} ones in each of x and y; ${HQC_SEAL_ONES} in each of r1, r2 and e; a
  Reed-Solomon code of length 90 over Reed-Muller blocks of 640 bits; a decoding failure rate
  designed below 2<sup>-256</sup>; public key ${HQC_PK}, ciphertext ${HQC_CT}, shared secret
  32 B. a ciphertext that was tampered with decapsulates to a random secret instead of an error
  (implicit rejection).</p>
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
  ${figs(
    figure(
      FIG_THREE,
      "Three encapsulations, one root",
      "ctId, to the identity key, authenticates the other side. ctMt, to this week's key, and ctOt, to a one-time key, give forward secrecy. The secrets are hashed into the first root.",
    ),
    figure(
      FIG_TREE_PROOF,
      "Why the weekly key can be trusted",
      "An id is a hash over the identity key and the root of this tree. A weekly key arrives with its 9 sibling hashes; hashing up from the leaf must give that root, or the key is refused.",
    ),
    figure(
      FIG_PROOF,
      "A forged init gets no answer",
      "Before a new conversation is accepted, the receiver challenges the sender's identity key. The proof covers a hash of the whole init, so it cannot be replayed for another one.",
    ),
  )}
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
  ${figs(
    figure(
      FIG_TURNS,
      "Taking turns",
      "The two sides step in turn. A side may step once the other's step has arrived, and does when its chain has carried 32 messages or lived 15 minutes.",
    ),
    figure(
      FIG_CHAIN,
      "One key per message",
      "Inside a chain, each message key is derived from the chain key and used once. The chain key then moves on through a one-way function, so an earlier one cannot be recomputed from it.",
    ),
    figure(
      FIG_HEAL,
      "A step mixes in a new secret",
      "A step encapsulates to the other side's newest key and hashes the result into the root. Keys copied from the stepping phone do not include that secret, so they open nothing after it.",
    ),
  )}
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
  <p>Three frames with their parts in order: a message, a message that steps, and the init
  that opens a conversation.</p>
  ${FRAME_SHEET}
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
  "cat server/topics",
  `
  <h2>The topics the server routes by</h2>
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
`;

const securityPage = securityPageOf(PROTOCOL);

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
 * The product is Frncaa; the App Store listing still carries the former name
 * (APP_STORE_NAME) until a new version changes it, so these pages bridge the
 * two on first mention rather than silently renaming a product inside its own
 * terms of service.
 */

const privacyPage = shell(
  {
    title: "Frncaa privacy policy",
    path: "privacy",
    desc:
      "What the frncaa server holds and what it does not: no message content except a " +
      "report you send, no phone number, no email address, no address book.",
  },
  `<div class="doc">
  <h1>privacy policy</h1>
  <p class="updated">last updated: ${PRIVACY_UPDATED}</p>

  <p>frncaa (listed on the App Store as ${APP_STORE_NAME}) is an end-to-end encrypted messenger. This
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
        holds at most 1000 messages and ends after seven days offline: past either limit,
        undelivered messages are dropped, oldest first, and never arrive.</li>
    <li><strong>Push token</strong> — if you enable notifications, so we can wake your device
        through Apple, or through Google on Android. Notification payloads contain no message
        content.</li>
    <li><strong>Encrypted photos and videos</strong> — a file you send is encrypted on your
        device and stored, unreadable to us, at Cloudflare until it is deleted 14 days after
        upload. We keep which account uploaded it, its size and when, for up to 90 days.</li>
    <li><strong>Contacts you removed</strong> — that two accounts were contacts is remembered
        for 30 days after it ends, so that a report can still be filed, then deleted.</li>
    <li><strong>A message you report, if you report one</strong> — reporting uploads your
        own copy of that message so a human can read it (App Store Guideline 1.2 requires a
        way to report content, and a report with nothing to look at is a complaint). A
        report also records who filed it, who it is about, and which conversation it came
        from. It is <a href="/eula">deleted after 90 days</a>. We cannot verify an excerpt —
        it is the reporter's own copy and anyone could type anything — so it is read as what
        somebody handed in, not as proof of what was said.</li>
    <li><strong>A report you send from this website, if you send one</strong> — the form at
        <a href="${REPORT_PATH}">${CANONICAL_HOST}${REPORT_PATH}</a> emails us what you type into it: the
        username you are reporting, the reason, your description and, only if you give one, your
        email address. Resend, an email service, delivers that email. To keep the form
        from being flooded, a scrambled form of your network address is counted for one hour and
        then discarded. We keep the email until the report is handled, and no longer than 90
        days.</li>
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
        <a href="${SUPPORTERS_URL}">supporters</a> page, that name is stored on its own: no email,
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
  <p>Your identity's private key is stored in your device's hardware-backed key store (the
  Keychain and Secure Enclave on Apple devices, the Android Keystore on Android), protected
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

  <h2>age</h2>
  <p>frncaa is for adults. You must be at least 18 to use it, and we do not knowingly collect
  data from anyone younger.</p>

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
  <p>We use DigitalOcean (servers and database), Apple and Google (push notifications),
  Stripe (donations), Cloudflare (network, edge and encrypted file storage),
  Resend (delivering a report sent from this website),
  Sentry (crash reporting), Better Stack (server logs) and, only if you turn on the helper's
  AI replies, Anthropic (AI replies). Each processes only the limited data described above under their own privacy
  terms.</p>

  <h2>who is responsible</h2>
  <p>frncaa is run by one person, ${PUBLISHER}, in France. That person is the data controller.
  Privacy questions and requests: <a href="mailto:${PRIVACY_EMAIL}">${PRIVACY_EMAIL}</a>. See the
  <a href="/legal">legal notice</a>.</p>

  <h2>why we are allowed to use this data</h2>
  <ul>
    <li><strong>To provide the service you asked for</strong> — your account, your contacts,
        delivery and notifications.</li>
    <li><strong>Because the law requires it, or to keep people safe</strong> — reports, bans,
        and answers to authorities.</li>
    <li><strong>For the security of the service</strong> — server logs.</li>
    <li><strong>With your consent, which you can withdraw in the app</strong> — crash reports
        and the helper's AI replies.</li>
  </ul>

  <h2>where your data is</h2>
  <p>Our servers and database are in the United Kingdom (London), rented from DigitalOcean.
  Cloudflare carries the traffic and stores encrypted files. Server logs go to Better Stack and
  report emails through Resend, both in the United States. The United Kingdom is covered by a
  European adequacy decision. For providers in the United States, the transfer rests on the
  EU–US Data Privacy Framework where the provider is certified under it, and on standard
  contractual clauses otherwise.</p>

  <h2>your rights</h2>
  <p>You can ask for a copy of what we hold about your account, have it corrected, have it
  deleted, or object to a use of it. Deleting is in the app itself: <em>settings → delete
  account</em>. For the rest, write to <a href="mailto:${PRIVACY_EMAIL}">${PRIVACY_EMAIL}</a> with
  your username; we may ask you to show the account is yours, and we answer within one month.
  You can also complain to the French data protection authority, the CNIL
  (<a href="https://www.cnil.fr" rel="noopener">cnil.fr</a>).</p>

  <h2>requests from authorities</h2>
  <p>We answer lawful requests with what this page lists, and cannot hand over the content of
  messages. See <a href="/law-enforcement">requests from authorities</a>.</p>

  <h2>changes</h2>
  <p>We may update this policy; material changes will be reflected by the date above.</p>

  <h2>contact</h2>
  <p>Questions about privacy: <a href="mailto:${PRIVACY_EMAIL}">${PRIVACY_EMAIL}</a>.</p>
</div>`,
);

const termsPage = shell(
  {
    title: "Frncaa terms of service",
    path: "terms",
    desc:
      "The terms for using Frncaa, the post-quantum encrypted messenger for iPhone and " +
      "iPad. Nothing is sold in the app; donations unlock no feature.",
  },
  `<div class="doc">
  <h1>terms of service</h1>
  <p class="updated">last updated: ${LEGAL_UPDATED}</p>

  <p>By using frncaa (listed on the App Store as ${APP_STORE_NAME}) you agree to these terms.</p>

  <h2>who provides the service</h2>
  <p>frncaa is provided by ${PUBLISHER}, an individual, in France. See the
  <a href="/legal">legal notice</a>.</p>

  <h2>age</h2>
  <p>You must be at least 18 years old to use frncaa.</p>

  <h2>the service</h2>
  <p>frncaa provides end-to-end encrypted one-to-one messaging. You are responsible for your device,
  your identity keys, and the people you communicate with. Because messages are encrypted
  end-to-end and the keys exist only on your device, we cannot recover lost keys or message
  history — for anyone, under any circumstances.</p>

  <h2>reliability and diagnostics</h2>
  <p>To keep the service running and to fix problems, the app can send crash reports via
  Sentry if you turn them on, as described in our
  <a href="/privacy">privacy policy</a>. This never includes the content of your messages.</p>

  <h2>acceptable use</h2>
  <p>You agree not to use frncaa to break the law, harass others, distribute malware, or
  infringe others' rights. We may decline service to accounts that abuse the network.</p>
  <p>That clause used to have nothing behind it. It does now: the
  <a href="/eula">end-user licence agreement</a> sets out what is not allowed and what
  happens to accounts that do it, every message in the app can be reported, anyone can be
  blocked, and reports are acted on within 24 hours. Where that page and this one disagree
  about acceptable behaviour, that page governs.</p>
  <p>If your account was removed and you think that was a mistake, write to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>: a person will review it.</p>

  <h2>donations</h2>
  <p>frncaa is free. Nothing is sold, here or in the app, on any platform: there is no
  subscription, no paid tier and no in-app purchase, and no feature depends on payment.
  Donations are entirely voluntary and are processed by <strong>Stripe</strong>.</p>
  <p>A donation <strong>purchases nothing</strong> — no product, no feature, no service, and
  no promise that any future feature will exist. It creates no entitlement and no refund
  obligation. We are not a registered charity and donations are <strong>not
  tax-deductible</strong>; frncaa is an independent project run by one person, and the money
  goes to that person's hosting bill.</p>
  <p>A recurring donation renews until cancelled. To cancel, use the billing-portal link in
  the emails Stripe sends you. If you would like a donation refunded, write to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> — we are not obliged to refund one
  and will not pretend otherwise, but we would rather return money than keep it from someone
  who regrets giving it.</p>
  <p>If you give a name at checkout it is published on the
  <a href="${SUPPORTERS_URL}">supporters</a> page. That is the only thing a donation records on
  this server; write to the address above to have a name removed.</p>

  <h2>the helper's AI replies</h2>
  <p>If you turn on AI replies from <strong>@helper</strong> (<code>/ai on</code>), its answers
  are written by an AI model (Claude Haiku, by Anthropic). They can be wrong, they are not
  advice of any kind, and nothing that matters should rest on them. Do not send the helper
  anything you would not want sent to Anthropic; see the <a href="/privacy">privacy
  policy</a>.</p>

  <h2>no warranty</h2>
  <p>frncaa is provided "as is", without warranties of any kind. We do not guarantee
  uninterrupted or error-free service. The security properties described on this site are
  described accurately to the best of our knowledge, including their published limits, but
  they are not a warranty.</p>

  <h2>limitation of liability</h2>
  <p>To the maximum extent permitted by law, we are not liable for indirect or consequential
  damages arising from your use of the service.</p>

  <h2>law and courts</h2>
  <p>These terms are governed by French law. If you use frncaa as a consumer, you keep the
  protection of the mandatory rules of the country where you live, and you may bring a claim
  before its courts.</p>

  <h2>contact</h2>
  <p><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
</div>`,
);

/* ── /legal ─────────────────────────────────────────────────────────────────
 * The legal notice. French law (the LCEN) asks a public site to name who
 * publishes it and who hosts it, with the host's address. Two hosts are named
 * because there are two: Cloudflare serves these pages, and the messaging
 * service runs on rented servers.
 *
 * ⚠️ The addresses are the ones each company gives for legal notices. Check
 * them against the providers' own terms when this page is next edited.
 */
const legalPage = shell(
  {
    title: "Frncaa legal notice",
    path: "legal",
    desc:
      "Who publishes Frncaa and runs the service, how to reach them, which companies host the " +
      "site and the servers, and how to report illegal content.",
  },
  `<div class="doc">
  <h1>legal notice</h1>
  <p class="updated">last updated: ${LEGAL_UPDATED}</p>

  <h2>publisher</h2>
  <p>This site and the frncaa service are published and run by ${PUBLISHER}, an individual, in
  France, who is also the director of publication.</p>
  <p>Contact: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>

  <h2>hosting</h2>
  <p>This site is served by Cloudflare, Inc., 101 Townsend St., San Francisco, California 94107,
  United States (<a href="https://www.cloudflare.com" rel="noopener">cloudflare.com</a>).</p>
  <p>The messaging service runs on servers rented from DigitalOcean, LLC, 105 Edgeview Drive,
  Ste. 425, Broomfield, CO 80021, United States
  (<a href="https://www.digitalocean.com" rel="noopener">digitalocean.com</a>), in its London data
  centre.</p>

  <h2>reporting illegal content</h2>
  <p>Use the <a href="${REPORT_PATH}">report form</a>, or the report action on any message in the
  app. A person reads every report, and we act within 24 hours.</p>
  <p>Authorities: see <a href="/law-enforcement">requests from authorities</a>.</p>

  <h2>the code and the name</h2>
  <p>The code is published under the licences described on the
  <a href="/open-source">open source</a> page. The name Frncaa and its icon are not covered by
  those licences.</p>

  <h2>your data</h2>
  <p>See the <a href="/privacy">privacy policy</a> and the <a href="/terms">terms of service</a>.</p>
</div>`,
);

/* ── /law-enforcement ───────────────────────────────────────────────────────
 * What an authority can ask for, and how. It exists so that a request asks for
 * the right thing, and so that "we cannot hand over content" is read before a
 * request is written rather than in the answer to it.
 *
 * ⚠️ Every line of "what we hold" is a row of the database, and
 * `hqcat-ops account` prints the same list (docs/runbooks/account-export.md).
 * A table added to the schema changes this page on the same day.
 */
const lawPage = shell(
  {
    title: "Frncaa and requests from authorities",
    path: "law-enforcement",
    desc:
      "What Frncaa holds for an account and what it cannot produce: no message content and " +
      "no key. How an authority sends a lawful request, in France and from abroad.",
  },
  `<div class="doc">
  <h1>requests from authorities</h1>
  <p class="updated">last updated: ${LEGAL_UPDATED}</p>

  <p>We answer every lawful request, in writing, with what we hold. This page says what that
  is, so that a request can ask for the right thing.</p>

  <h2>what we hold for an account</h2>
  <ul>
    <li>the username it chose, its account id and its public keys;</li>
    <li>when it was created, and when its current sessions were issued;</li>
    <li>its contacts, invitations and blocks, as account ids;</li>
    <li>a push token for each device that allowed notifications. Apple or Google issued it,
        and only they can tie it to a device;</li>
    <li>for each encrypted file it uploaded, the size and the time. The file itself is deleted
        after 14 days and is unreadable to us;</li>
    <li>any report it filed, or that was filed about it, for 90 days.</li>
  </ul>

  <h2>what we do not hold, and cannot produce</h2>
  <ul>
    <li><strong>The content of messages and files.</strong> They are encrypted on the sender's
        device and decrypted on the recipient's, with keys that never leave those devices. We
        hold no key and have no technical means of obtaining one. This is not a refusal: there
        is nothing to hand over. <a href="/security">How the encryption works</a>.</li>
    <li><strong>An email address, a phone number or a legal name.</strong> None is asked for.
        A request that gives only one of these matches nothing here.</li>
    <li><strong>A history of network addresses.</strong> Our database records none. Our
        servers' own system logs can show connection addresses for a short time, so ask
        promptly.</li>
  </ul>

  <h2>how to send a request</h2>
  <p>Write to <a href="mailto:${LEGAL_EMAIL}">${LEGAL_EMAIL}</a> from an official address. Give
  the legal basis, the procedure number, the requesting authority, and the username or account
  id concerned. We acknowledge every request and answer it in writing.</p>

  <h2>authorities outside france</h2>
  <p>frncaa is run from France. We respond to requests received through the French authorities
  under mutual legal assistance and, from European Union member states, to European production
  and preservation orders. If a life is in danger, say so and we will answer at once.</p>

  <h2>what we will not do</h2>
  <p>We will not weaken the encryption, add a hidden recipient to a conversation, or ship a
  different app to one person. The <a href="/open-source">code is published</a> so that this can
  be checked.</p>

  <h2>see also</h2>
  <p><a href="/privacy">privacy policy</a> · <a href="/legal">legal notice</a></p>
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
    title: "Frncaa end-user licence agreement",
    path: "eula",
    desc:
      "The Frncaa licence agreement: the zero-tolerance policy for abusive content, how to " +
      "report a message, how to block a user, and the 24-hour rule.",
  },
  `<div class="doc">
  <h1>end-user licence agreement</h1>
  <p class="updated">last updated: ${LAST_UPDATED}</p>

  <p>This agreement covers your use of frncaa (listed on the App Store as ${APP_STORE_NAME}). You
  accept it in the app, before you create an identity. If you do not accept it, do not use
  the app. It sits alongside our <a href="/terms">terms of service</a> and
  <a href="/privacy">privacy policy</a>; where this page and /terms disagree about acceptable
  behaviour, this page governs.</p>

  <h2>no objectionable content, and no abusive users</h2>
  <p>There is <strong>zero tolerance</strong> for objectionable content or abusive behaviour.
  You agree not to use frncaa to send, request or solicit:</p>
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
    title: "Frncaa support",
    path: "support",
    desc:
      "Help with Frncaa: how to reach a person, what happens to your identity if you " +
      "reinstall, how to delete your account, and how to stop a donation.",
  },
  `<div class="doc">
  <h1>support</h1>
  <p class="updated">happy to help.</p>
  <p>Help with Frncaa, the private, end-to-end encrypted messenger for iPhone and iPad: how to
  reach a person, report abuse, keep your identity through a reinstall, delete your account or
  stop a donation.</p>

  <h2>contact</h2>
  <p>Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and we will get back to you.</p>

  <h2>report abuse</h2>
  <p>If an account is harassing, scamming or threatening someone, tell us. In the app, hold the
  message and choose <strong>report</strong>, or open the contact's screen. If the app is not an
  option, use the form: a person reads every report, and we act within 24 hours.</p>
  <p><a class="cap" href="${REPORT_PATH}">report abuse</a></p>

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
    title: "Donate to Frncaa, a free open-source messenger",
    path: "donate",
    desc:
      "frncaa is free for everyone and sells nothing. Here is the itemised hosting bill it " +
      "runs on, and an honest list of what a donation does not buy.",
  },
  `
${sec(
  "cat donate/what-this-is",
  `
  <h1>why frncaa asks for donations</h1>
  <p>frncaa is a post-quantum end-to-end encrypted messenger for iOS and macOS. I built it to
  find out whether I could — an entire messaging stack, from the KEM up: the handshake, the
  ratchet, the broker authorization, the infrastructure, the apps. It is a demonstration of
  what I can build, and it is also a real product that really works, which is the only kind of
  demonstration worth anything.</p>
  <p>A donation keeps a free, open-source, private messenger online: no ads, no investors and
  no tracking, with the servers and the hosting bill below paid by one person.</p>

  <div class="grid">
    <div class="card acc"><i></i>
      <span class="lbl">the part most projects would hedge</span>
      <p>This is <strong>not a hybrid</strong>. There is no X25519 underneath and no ML-KEM
      folded in beside it. Nearly every post-quantum deployment ships hybrid so that breaking
      the newer algorithm still leaves a classical one standing. frncaa has no such fallback:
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
  ${COST_MAP}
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
  <a href="${SUPPORTERS_URL}">supporters</a> page, stored on its own with nothing to join it to.</p>
  <h2>Get Frncaa</h2>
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
const androidPage = shell(
  {
    title: "android preview",
    path: "android",
    desc: "An early build of frncaa for Android, for friends trying it before it reaches Google Play.",
    indexable: false,
  },
  `<div class="doc">
  <h1>android preview</h1>
  <p class="updated">an early build, for friends, before the app reaches Google Play.</p>

  <div class="card acc"><span class="lbl">get the apk</span>
    <p><a class="btn" href="${ANDROID_APK_URL}">download frncaa for android</a></p>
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
Disallow: /download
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
 * Where to report a vulnerability, in the place a researcher's tools look
 * (RFC 9116). SECURITY.md in the repository is the policy; this points at it.
 * The file must carry an expiry less than a year away: test/seo.test.mjs fails
 * a month before this one runs out, as the reminder to move it.
 */
const SECURITY_TXT_PATH = "/.well-known/security.txt";
const SECURITY_TXT = `Contact: ${ORG_URL}/security/advisories/new
Contact: mailto:${CONTACT_EMAIL}
Expires: 2027-12-01T00:00:00.000Z
Preferred-Languages: en
Canonical: ${SITE_ORIGIN}${SECURITY_TXT_PATH}
Policy: ${ORG_URL}/blob/main/SECURITY.md
`;

/**
 * IndexNow: how a site tells Bing, and the search engines and assistants that
 * read Bing's index, that a page changed, instead of waiting to be crawled.
 * The key proves the notice comes from this site by being served from it. It
 * is public by design. scripts/indexnow.mjs sends the notice after a deploy.
 */
const INDEXNOW_KEY = "0dbb7afdbcc067fa4b9d9a0257768c40";
const INDEXNOW_PATH = `/${INDEXNOW_KEY}.txt`;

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
    desc: "No such path on frncaa.",
    // No canonical and no og:url: this document has no address of its own, and
    // pointing one at /404 would invite a crawler to index the error page.
    indexable: false,
  },
  `${sec(
    "cat .",
    `
  <h1>404</h1>
  <p>no such path. <a href="/">back to frncaa</a>.</p>`,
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
        desc: "The Frncaa team's current announcement to everyone who uses the app.",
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
        desc: "Publish or clear the Frncaa announcement.",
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

/* ── /report-abuse ───────────────────────────────────────────────────────────
 * A form for reporting an account, for people who cannot report from the app:
 * someone who does not use Frncaa, a parent, or a user who has lost the
 * conversation. It emails the operator; it stores nothing.
 *
 * It is not at /report, because that path is the API the apps post their own
 * reports to (services/server/src/server/api.ts), and it never reaches this
 * Worker. An in-app report carries the message and proves the reporter was in
 * the conversation; this form can prove neither, and the page and the email
 * both say so.
 *
 * The categories are the server's REPORT_CATEGORIES
 * (services/server/src/server/db/reports.ts), with the labels the app shows
 * (apps/apple/HQChat/Views/Chat/ReportSheet.swift). test/report.test.mjs reads
 * the server's list and fails when the two differ.
 *
 * Keeping bots out, with no script on the page:
 *   - the POST must come from this page (`fromThisSite`);
 *   - a field people cannot see must stay empty; a filled one gets the same
 *     "sent" page a person gets, and no email;
 *   - the form carries a token signed for the address that asked for it, good
 *     from REPORT_MIN_S to REPORT_MAX_AGE_S after the page was served, and
 *     accepted once;
 *   - an address sends REPORT_PER_ADDRESS reports per REPORT_WINDOW_S, and the
 *     whole form REPORT_PER_DAY a day, so a flood cannot bury the mailbox.
 * The counters live in the announcement store under `report:` keys. An address
 * is counted under a keyed hash, never stored as it is.
 *
 * The email goes out through Resend's API (https://resend.com/docs/api-reference/emails/send-email),
 * so the sender's domain has to be one verified in the Resend account.
 *
 * Bindings (infra/terraform/cloudflare.tf): RESEND_API_KEY, the Resend key, and
 * REPORT_FORM_KEY, the key that signs the token; without either the page says
 * the form is off and gives the address to write to. REPORT_TO and REPORT_FROM
 * replace the two addresses below when an environment sets them.
 */
const RESEND_URL = "https://api.resend.com/emails";
const REPORT_SEND_TIMEOUT_MS = 8000;
const REPORT_SENDER = `reports@${MAIL_HOST}`;
const REPORT_CATEGORIES = [
  ["harassment", "harassment or bullying"],
  ["spam", "spam or a scam"],
  ["sexual", "sexual content"],
  ["violence", "violence or threats"],
  ["csae", "child sexual abuse or exploitation"],
  ["other", "something else"],
];
const REPORT_USERNAME = /^[a-zA-Z0-9_]{3,32}$/;
const REPORT_EMAIL_SHAPE = /^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[^\s@<>"',;:\\]{2,}$/;
const REPORT_DETAILS_MIN = 20;
const REPORT_DETAILS_MAX = 2000;
const REPORT_BODY_MAX = 16 * 1024;
const REPORT_MIN_S = 4;
const REPORT_MAX_AGE_S = 2 * 60 * 60;
const REPORT_PER_ADDRESS = 3;
const REPORT_WINDOW_S = 60 * 60;
const REPORT_PER_DAY = 40;

/** HMAC-SHA256 of `text` under the form key, base64url. */
async function reportMac(env, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.REPORT_FORM_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

/** The form's token: when the page was served, signed together with who asked for it. */
const reportToken = async (env, ip, now) => `${now}.${await reportMac(env, `form|${now}|${ip}`)}`;

/** Why a token is refused ("early", "old", "forged"), or null when it is good. */
async function reportTokenProblem(env, ip, token, now) {
  const [stamp, mac, extra] = String(token).split(".");
  const served = Number(stamp);
  if (extra !== undefined || !mac || !Number.isSafeInteger(served)) return "forged";
  const expected = await reportMac(env, `form|${served}|${ip}`);
  let diff = mac.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= (mac.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
  if (diff !== 0) return "forged";
  const age = (now - served) / 1000;
  if (age < REPORT_MIN_S) return "early";
  return age > REPORT_MAX_AGE_S ? "old" : null;
}

/** Text a person typed, with line ends made one kind and control characters dropped. */
const reportText = (v) =>
  String(v ?? "")
    .replace(/\r\n?/g, "\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .trim();

/** The fields of a submitted form, cleaned, and what is wrong with them. */
function reportFields(form) {
  const values = {
    username: reportText(form.get("username")).replace(/^@/, ""),
    category: reportText(form.get("category")),
    details: reportText(form.get("details")),
    email: reportText(form.get("email")),
  };
  const problems = [];
  if (!REPORT_USERNAME.test(values.username))
    problems.push("the username is 3 to 32 letters, digits or underscores, as it shows in the app.");
  if (!REPORT_CATEGORIES.some(([id]) => id === values.category)) problems.push("choose what happened.");
  if (values.details.length < REPORT_DETAILS_MIN)
    problems.push(`tell us what happened, in at least ${REPORT_DETAILS_MIN} characters.`);
  if (values.details.length > REPORT_DETAILS_MAX)
    problems.push(`that is ${values.details.length} characters; the most is ${REPORT_DETAILS_MAX}.`);
  if (values.email && (values.email.length > 254 || !REPORT_EMAIL_SHAPE.test(values.email)))
    problems.push("that email address does not look right; leave it empty if you want no reply.");
  return { values, problems };
}

/** The email the operator gets. Plain text: nothing typed into the form is ever markup. */
function reportEmail(values, now) {
  const label = REPORT_CATEGORIES.find(([id]) => id === values.category)[1];
  const urgent = values.category === "csae" ? "URGENT " : "";
  return {
    subject: `${urgent}Frncaa report: ${values.category}, @${values.username}`,
    text: `A report sent from the form at ${SITE_ORIGIN}${REPORT_PATH}.

About:     @${values.username}
Reason:    ${label} (${values.category})
Reply to:  ${values.email || "no address given"}
Sent:      ${new Date(now).toISOString()}

What happened:
${values.details}

--
The web form cannot check who sent this, or that they ever talked to
@${values.username}. Reports made in the app carry the message and arrive in the
admin dashboard instead.
`,
  };
}

const REPORT_HEAD = {
  title: "Report abuse on Frncaa",
  path: "report-abuse",
  desc: "Report a Frncaa account for harassment, spam, threats or abuse. A person reads every report.",
  indexable: false,
};

const reportAnswer = (inner, status) =>
  new Response(shell(REPORT_HEAD, `<div class="doc">${inner}</div>`), {
    status,
    headers: {
      ...HEADERS,
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // The site's no-referrer makes a browser send `Origin: null` on this
      // form's own POST; same-origin keeps the real origin on it.
      "referrer-policy": "same-origin",
    },
  });

const REPORT_WRITE = `<p>You can still write to <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>`;

/** The page when there is no form to show: the form is off, or it is over its limits. */
const reportClosed = (message, status) =>
  reportAnswer(`<h1>Report abuse</h1><p class="lede">${message}</p>${REPORT_WRITE}`, status);

const REPORT_SENT = `<h1>Report sent</h1>
  <p class="lede">Thank you. A person reads every report, and we act on reports within 24 hours.</p>
  <p>If you left an email address, we may write to you there to ask for more. If the account keeps
  bothering you in the app, block it from its contact screen: it will not be told.</p>
  <p class="more"><a href="/support">back to support</a></p>`;

/** The form, with what was typed put back and what was wrong said above it. */
function reportForm(token, values = {}, problems = [], status = 200) {
  const said = problems.length
    ? `<div class="card warn" role="alert"><span class="lbl">not sent yet</span>
    <ul class="bare">${problems.map((p) => `<li>${html(p)}</li>`).join("")}</ul></div>`
    : "";
  const picks = REPORT_CATEGORIES.map(
    ([id, label]) =>
      `<label class="pick"><input type="radio" name="category" value="${id}" required${values.category === id ? " checked" : ""}><span>${label}</span></label>`,
  ).join("\n      ");
  return reportAnswer(
    `<h1>Report abuse</h1>
  <p class="lede">Tell us about a Frncaa account that is harassing, scamming or threatening
  someone. A person reads every report, and we act within 24 hours.</p>

  <div class="card acc"><span class="lbl">if you use the app, report there</span>
    <p>Hold the message and choose <strong>report</strong>, or open the contact's screen. A report
    made in the app carries the message itself and shows us you were in the conversation. This
    form can do neither, so it is for when the app is not an option.</p></div>
  <div class="card warn"><span class="lbl">if someone is in danger now</span>
    <p>Call your local emergency number first. This form is read within a day, not within
    minutes.</p></div>

  ${said}
  <form class="report" method="post" action="${REPORT_PATH}">
    <p class="field"><label for="r-user">their username</label>
      <input id="r-user" type="text" name="username" value="${attr(values.username ?? "")}" placeholder="username" required
        maxlength="33" autocomplete="off" autocapitalize="none" spellcheck="false">
      <span class="hint">As it shows in the app, with or without the @.</span></p>

    <fieldset class="field"><legend>what happened</legend>
      ${picks}
    </fieldset>

    <p class="field"><label for="r-details">tell us what happened</label>
      <textarea id="r-details" name="details" rows="8" required minlength="${REPORT_DETAILS_MIN}"
        maxlength="${REPORT_DETAILS_MAX}">${html(values.details ?? "")}</textarea>
      <span class="hint">What they did and when. Do not paste passwords or keys.</span></p>

    <p class="field"><label for="r-email">your email, if you want a reply</label>
      <input id="r-email" type="email" name="email" value="${attr(values.email ?? "")}" maxlength="254" autocomplete="email">
      <span class="hint">Optional. It is used to answer this report and for nothing else.</span></p>

    <p class="hp" aria-hidden="true"><label>leave this one empty
      <input type="text" name="website" tabindex="-1" autocomplete="off"></label></p>
    <input type="hidden" name="t" value="${attr(token)}">

    <p class="note">what is sent: the username, the reason, your description and, if you gave one,
    your email address, by email to the person who runs Frncaa. nothing else about you is attached.</p>
    <p><button class="stop" type="submit">send report</button></p>
  </form>`,
    status,
  );
}

/**
 * Hands one email to Resend. `once` names this report: Resend sends one email
 * per idempotency key, so a request sent twice cannot become two emails.
 */
async function reportSend(env, mail, once) {
  const res = await fetch(RESEND_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": `report-${once}`,
    },
    body: JSON.stringify({
      from: `Frncaa report form <${env.REPORT_FROM || REPORT_SENDER}>`,
      to: [env.REPORT_TO || CONTACT_EMAIL],
      subject: mail.subject,
      text: mail.text,
      ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
    }),
    signal: AbortSignal.timeout(REPORT_SEND_TIMEOUT_MS),
  });
  if (!res.ok) throw Object.assign(new Error("Resend refused the email"), { status: res.status });
}

async function reportAbuse(request, env) {
  const store = env?.ANNOUNCEMENTS;
  if (!store || !env?.RESEND_API_KEY || !env?.REPORT_FORM_KEY)
    return reportClosed("The report form is not set up on this deployment.", 503);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const now = Date.now();
  const fresh = () => reportToken(env, ip, now);
  if (request.method === "GET" || request.method === "HEAD") return reportForm(await fresh());
  if (request.method !== "POST") return reportForm(await fresh(), {}, ["use the form."], 405);
  // The form is only ever posted from this page.
  if (!fromThisSite(request)) return reportForm(await fresh(), {}, ["refused: another site sent this."], 403);

  if (Number(request.headers.get("content-length") || 0) > REPORT_BODY_MAX)
    return reportForm(await fresh(), {}, ["that is too much text for this form."], 413);
  let form;
  try {
    form = await request.formData();
  } catch {
    return reportForm(await fresh(), {}, ["the form could not be read."], 400);
  }
  // A field no person sees or reaches: whatever fills it gets the page a person would, and no email.
  if (String(form.get("website") ?? "") !== "") return reportAnswer(REPORT_SENT, 200);

  const { values, problems } = reportFields(form);
  const token = String(form.get("t") ?? "");
  const tokenProblem = await reportTokenProblem(env, ip, token, now);
  if (tokenProblem === "forged")
    return reportForm(await fresh(), values, ["this form was not the one we gave you; send it again."], 400);
  if (tokenProblem === "old") problems.push("this page was open for a long time; check the report and send it again.");
  if (tokenProblem === "early") problems.push("that was very fast; check the report and send it again.");
  if (problems.length) return reportForm(await fresh(), values, problems, 400);

  const usedKey = `report:used:${token.split(".")[1]}`;
  if (await store.get(usedKey)) return reportAnswer(REPORT_SENT, 200);

  const fromKey = `report:from:${(await reportMac(env, `address|${ip}`)).slice(0, 22)}`;
  const dayKey = `report:day:${new Date(now).toISOString().slice(0, 10)}`;
  const [fromCount, dayCount] = (await Promise.all([store.get(fromKey), store.get(dayKey)])).map((n) => Number(n || 0));
  if (fromCount >= REPORT_PER_ADDRESS)
    return reportClosed("You have sent several reports in the last hour; the form takes more later.", 429);
  if (dayCount >= REPORT_PER_DAY) return reportClosed("The form has taken all the reports it can today.", 429);

  // Counted before sending, so a failing mail service cannot be hammered either.
  await Promise.all([
    store.put(usedKey, "1", { expirationTtl: REPORT_MAX_AGE_S }),
    store.put(fromKey, String(fromCount + 1), { expirationTtl: REPORT_WINDOW_S }),
    store.put(dayKey, String(dayCount + 1), { expirationTtl: 2 * 24 * 60 * 60 }),
  ]);
  try {
    await reportSend(env, { ...reportEmail(values, now), replyTo: values.email }, token.split(".")[1]);
  } catch (error) {
    // The status or the kind of failure only: Resend's answer can carry an address.
    console.error("report email failed", error?.status ?? error?.name ?? "unknown");
    return reportClosed("The report could not be sent just now.", 502);
  }
  return reportAnswer(REPORT_SENT, 200);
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

/**
 * The system a request came from, as far as its User-Agent says: "apple" for an
 * iPhone, iPad or Mac, "android", or "" for anything else. Read here because
 * no page runs a script that could tell. Android is asked first: its browsers
 * name Safari and "like Mac OS X" nowhere, but the order costs nothing.
 */
function deviceOf(request) {
  const agent = request.headers.get("user-agent") ?? "";
  if (/Android/i.test(agent)) return "android";
  if (/iPhone|iPad|iPod|Macintosh|Mac OS X/i.test(agent)) return "apple";
  return "";
}

/** A page with a download button: the button gets the mark of the system that asked for the page. */
function pageFor(request, html) {
  const device = deviceOf(request);
  const res = page(html.replaceAll(OS_SLOT, device ? brand(device) : ""));
  res.headers.set("vary", "user-agent");
  return res;
}

/** A file held in this source as base64: the icons, the social card, the fonts and the app screens. */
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
 * A move from one address to another, as one answer.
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
/**
 * A page that became part of another one. Permanent, so its links and its place
 * in a search index follow it; cached for an hour for the reason given above.
 * The address is relative, so a preview forwards to itself and not to production.
 */
function movedTo(path) {
  return new Response(null, {
    status: 301,
    headers: { ...HEADERS, location: path, "cache-control": "public, max-age=3600" },
  });
}

/**
 * "Download", for the device that asked: an iPhone, iPad or Mac goes to the App
 * Store, an Android phone to the Android page, and anything else to the list of
 * platforms on the front page. Temporary and never cached: the answer
 * depends on who asks, and the Android address changes when the Play listing opens.
 */
function downloadFor(request) {
  const to = { apple: DOWNLOAD_URL, android: "/android" }[deviceOf(request)] ?? "/#get";
  return new Response(null, {
    status: 302,
    headers: { ...HEADERS, location: to, "cache-control": "no-store", vary: "user-agent", "x-robots-tag": "noindex" },
  });
}

/**
 * The pages a person is sent to, as opposed to the files they load. On the
 * site's own domain the Worker is handed every address, so it tidies what the
 * edge tidies on the former host (the site_redirects rules in
 * infra/terraform/cloudflare.tf): a trailing slash, capitals, and the front
 * page asked for under a file name.
 */
const PAGES = new Set([
  "/",
  "/security",
  "/open-source",
  "/compare",
  "/faq",
  "/post-quantum-messaging",
  "/crypto",
  "/download",
  "/privacy",
  "/terms",
  "/eula",
  "/legal",
  "/law-enforcement",
  "/support",
  "/donate",
  "/android",
  "/announcement",
  REPORT_PATH,
]);
const FRONT_PAGE_NAMES = new Set(["/index.html", "/index.htm", "/home"]);

/**
 * The page an untidy address means, or null. Only a known page is ever
 * returned: "//other.example/" without its slash is an address on another
 * site, and a location built from what was asked would send a visitor there.
 */
function tidied(pathname) {
  const lower = pathname.toLowerCase();
  const page = FRONT_PAGE_NAMES.has(lower) ? "/" : lower.length > 1 && lower.endsWith("/") ? lower.slice(0, -1) : lower;
  return page !== pathname && PAGES.has(page) ? page : null;
}

/** A page the server draws: temporary, since which host draws it is an arrangement and not the page's address. */
function onTheServer(url) {
  return new Response(null, {
    status: 302,
    headers: { ...HEADERS, location: `${SERVER_ORIGIN}${url.pathname}${url.search}`, "cache-control": "no-store" },
  });
}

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
    // so. Safe to do blindly because on the server's host the edge only ever
    // hands this Worker a marketing path — see the note on CANONICAL_HOST.
    if (url.hostname !== CANONICAL_HOST && !isDevHost(url.hostname)) {
      const drawsServerPage = url.hostname === SERVER_HOST && SERVER_PAGE_FILES.has(url.pathname);
      if (!drawsServerPage) return redirectToCanonical(url);
    }

    const tidy = tidied(url.pathname);
    if (tidy) return movedTo(`${tidy}${url.search}`);
    if (SERVER_PAGES.includes(url.pathname)) return onTheServer(url);

    switch (url.pathname) {
      case "/":
        return pageFor(request, homePage.replace(ONLINE_SLOT, onlineLine(await onlineNow(env))));
      case "/security":
        return page(securityPage);
      case "/open-source":
        return page(openSourcePage);
      case "/compare":
        return page(comparePage);
      case "/faq":
        return pageFor(request, faqPage);
      case "/post-quantum-messaging":
        return page(pqPage);
      case "/crypto":
        return movedTo("/security#protocol");
      case "/donate":
        return page(donatePage);
      case "/privacy":
        return page(privacyPage);
      case "/terms":
        return page(termsPage);
      case "/eula":
        return page(eulaPage);
      case "/legal":
        return page(legalPage);
      case "/law-enforcement":
        return page(lawPage);
      case "/support":
        return page(supportPage);
      case "/android":
        return page(androidPage);
      case "/download":
        return downloadFor(request);
      case "/robots.txt":
        return respondText(ROBOTS_TXT, "text/plain");
      case "/sitemap.xml":
        return respondText(SITEMAP_XML, "application/xml");
      case "/llms.txt":
        return respondText(LLMS_TXT, "text/plain");
      case "/favicon.svg":
        return respondText(FAVICON_SVG, "image/svg+xml");
      case "/favicon.ico":
        return respondImage(FAVICON_ICO, "image/x-icon");
      case SECURITY_TXT_PATH:
        return respondText(SECURITY_TXT, "text/plain");
      case INDEXNOW_PATH:
        return respondText(INDEXNOW_KEY, "text/plain");
      case "/llms-full.txt":
        return respondText(LLMS_FULL_TXT, "text/plain");
      case "/apple-touch-icon.png":
        return respondImage(TOUCH_ICON_PNG, "image/png");
      case "/og.png":
        return respondImage(OG_PNG, "image/png");
      case "/live.js":
        return new Response(LIVE_JS, {
          headers: {
            ...HEADERS,
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "public, max-age=300",
          },
        });
      case "/fonts/inter.woff2":
        return respondImage(INTER_WOFF2, "font/woff2");
      case "/fonts/mono.woff2":
        return respondImage(MONO_WOFF2, "font/woff2");
      case "/shots/chats.webp":
        return respondImage(SHOT_CHATS, "image/webp");
      case "/shots/conversation.webp":
        return respondImage(SHOT_CONVERSATION, "image/webp");
      case "/shots/contact.webp":
        return respondImage(SHOT_CONTACT, "image/webp");
      case "/announcement":
        return announcementPage(env);
      case "/announcement.json":
        return announcementFeed(env);
      case "/announcement/edit":
        return editAnnouncement(request, env);
      case REPORT_PATH:
        return reportAbuse(request, env);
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

/** The same icon as /favicon.svg at 16, 32 and 48 pixels, for what asks for /favicon.ico whatever the page says. */
const FAVICON_ICO =
  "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";

const TOUCH_ICON_PNG =
  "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";

const OG_PNG =
  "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BWCaMx2XlperzBk4mwSP8xUtM0c9651buqSSQEkR7dqoBRt0qCJX9RWIORsEeVNcoVarLy0vuULxoz0mKCo/JjufkB2zDeaSE7xej6iO0P1wRk+ZPnj7P15pLC2tLNz3wm9yuOdI33nTT+wZu6W3Z+ibL/7OnTf+yBef+tVb973Xk8b7Xvjkm679gT9+5Bd9tH3jt73/tf9oav7c2MDuTz/6L3zILXu+63X7P7y0Mv97D/zce27+h0N9W/0tX3jq3+wfv23f+GvfdsOPPHb8M+989f82vzhxae7kF5/+tx+6/Rc9zxzq2/JH3/qnF2aO9NYHbtnz3qWV2VMTT995w4+MDe556dz99Vrf6MBuzw+/+tx/npg7/b1v+FdzS5OeH56efPaara/78tP//vETn/Wmb97znidPfNHHvHXve0f6d3zjxd/aOnTNtuGDd97ww75cnjl9z8mJp993689OzZ+dXjh391P/5ofe9h8ajZUXz98/3LvF53fL0DV//uj/lWfhPa/d+77lxtIn7/vJUoniga133LTrO/7imU8U84o3E801g/I1XZjOFCvn5lp36U0Jn4QwPpnREFnatehqKAU3gorHI6cb4XVxNn4lsTKrvJjVRPP9AM36MfTaFonz6i9mJq1T5NGsIKr3KizvPQjR6qN5/AzSKqMJCQkJCQlXFzzz6ekxbY6N+E95a2Iooh4uL3sm2KQok1NTrqNGd0UkN9Sz9KEbctYilho7B914L6wVvlkzMzOtphOFTnwU71lG0hqSyEsHrz04MjJKYeLY1hyROWzzqxQzonwYnKu+86477/TH7/6u9wwNDu7esxs10XER+URuNVI0VJcbtBcDHR0sL822oqao/xDVgqGRZqJthYKOLmGJAdfr9eXFZSR6rKxihTYoBA+1cNKS5AX7UYa6w+LK3NOn7nnh7H1j/btYRoNcSds5euOfPvrP7n7yV67f8ZZHj376hh1vmV+aHurdsnfslhfPfYNjnpp49lP3/+z9h/6HZ0r+54tn//JTD/zs+ODeXaM3eQXPnz985A89VXv8xOc8f/vS0//u+u1v+cYLn/zUAz831Lt129C1nouenzn86LE/n1242PRnefaRo398zzP/4ez0oRW39HsP/LwnkGMDe//n/T/9wOHfu3nvd/s4z52593e++Q/8s/r6C7/x0JE/vKY5RrSJ3lr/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g0LfxkydI/CHALLoPP6s2g9tIoQJCQkJCQmXD62JXNeccL02N3L4qEmXNB9Nskq8CKEknql9AsGVr4Y+dd3PjZbJWe3LzPoDaBUfVBnpMCwzT0qNrhXekj6mmC200usiZc+2qGOLxieyFV1ooQ0yry6XQKSdaiJIcUr5EopNXBe1gifeFgSvYePIHEJuB9PcRTRPrXi+gSea2uKCQhj8rFYIWTZp3dYvsLi46GnPAw88+L73vfcnfuLHnnrqKb507NixV73qxne/+x3veMfbf+Znfr7qbmxxHnDNNQd+6Id++JOf/M3HHns0ujQ2NvbWt965b99+f+Pg4OCf/dmfejf+1t/6oc985s9e85pbrr/+hv7+vs997rMvvXTota+97a673j4/P/+5z/35qVOnitt37dr94Q9/1CtXX/nKPY8//pi3ndVq73/fB7Kstv+a/T6Rd77z3X19fb/5m7/uL73vfR/cs3fvE088/rV7vzo6NvaRj3zUX/ra1772+OOP/sAP/A3PWg8fPvzZz/zZrbfe+h1vf4fnjf72UydPvvvd77nxppvOnTt3/Nixb37zL3fv3v2BD35PX1/vn/7JHx85cgQ2DAgvD/KKFTpiKnzwga9//RvuvOvtvpCLkEuXLj340APvfvd3HTt69OLFiy0SjRJrlzs1Q9h8f4rw6PVGoLmF8hbTvMHmK5GhfaMpXL5gds4hpanS15qhHuqQCGFCQkJCQsJlxUZxwm44YzubGy0V5iDiEI55a4OOgUSUR0tSQ02EqIIncDrMiDRrYrLCTA5B9b47RWhasEGwPFCH2FhWZwOnmKejeEYZE31METRXFgStD8F145MDUTXZCSUTijZoGrusDWKpZBCqSwBoZRfOV9EqJRInel0wr0g1E+LCTQcVCqEml5wVHjsXChJZjUQzf7JdTXWUUTmpjuiFwbm5udtuu2379m2f+cxnf/VX//3b3/4dngN89rOfLyJ8x3fc+aM/+iOtzNhjbObZZ5+5++7Pv+997/fk6tOf/pMXXniBL01MTDz44APT09P33POlD37we3bs2OEVP8++fCJ79uz53d/9La9NfeADf/Xs2TPXXnvwD/7g97Zs2XrLLbcyIfQc8o/+6A88h/T8xBPCwurQ8PAXvvB5H/iRj3zsk5/8DR//jjveODk5ceLk8S99+QtvfcudW7du3blr97PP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";

/* ── fonts and screens ───────────────────────────────────────────────────────
 * Inter (© The Inter Project Authors) and JetBrains Mono (© The JetBrains Mono
 * Project Authors), both under the SIL Open Font License 1.1
 * (https://openfontlicense.org), each cut down to the Latin characters the site
 * uses and kept variable in weight. Made from the nixpkgs `inter` and
 * `jetbrains-mono` packages with fonttools:
 *   pyftsubset InterVariable.ttf --unicodes=<latin> --flavor=woff2
 *     --layout-features=kern,liga,calt,ccmp,locl,mark,mkmk,case,tnum
 *   pyftsubset "JetBrainsMono[wght].ttf" --unicodes=<latin> --flavor=woff2
 *     --layout-features=kern,ccmp,locl,mark,mkmk,zero
 *
 * The three screens are the App Store screenshots of the iPhone app, scaled to
 * 570 by 1240 and saved as WebP (cwebp -q 80).
 */
const INTER_WOFF2 =
  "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";
const MONO_WOFF2 =
  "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";
const SHOT_CHATS =
  "UklGRmo+AABXRUJQVlA4IF4+AAAwiwGdASo6AtgEPm02l0mkIqUkIZF4mKANiWlu7sUXx7i/w+cjgQLHYH5GbstYeWDJ/xX+V+XfjcbQPaenjm9ZU8wjn385e1z/cfr173/7V/pfYF/Vvp7+Yj+jf5L9nfd1/2f7Ee679lPYE/nX+R///tXeqX/gv+R7BP7af//10f3S+Ev+u/8f90fa0///sAf//1AP/r14/W/+/fjh8AvFX75+WHn7+LfR/3v+6ftP/b/ckzP+if1v+39C/5L9sPyn+L/db/Ge5f+2/xn7l/3z0l+Wv9H9vvyEfk/8q/x/5r/mn7m/97/Yu8S0v/W/7j1BfVn6F/tP8B++H+J9Hn/c/xHqf9i//B/gfgA/ln9i/5P+B5JL1j2Av6v/pPVa/tP/h/sPRb+bf6//2/6X4C/59/cP+7/igqAdBI3sWfGPZAbDtNU2qnxQqMeyA2HJpYjSDSar184HrpbFidoMpsBrynJkOW9R3MJwZ6/xwtGBjxx/abwRBgtBHQctBWKzx5gcu9AiPCbOrettszrJVqLaQmwQzDzshm+tbKuhtgXywoZTP4NyzpqnwlkcH6Xw3caGnqCuZcgy4IdFGn0dqQCbPA/vIVCmgTIj0jAhX+/q4ojv1x2DV6HYMk3s8DHZAZJXuJpNAc9A/Rxs6odxMkjfFEjBze8R4WLUg4+uHRHtDZfIgOi7ISC/6UFIp4WqoMG4VUKeTioGw9cKYgjksl/SfLKlm9qCwhIPxbdaUPKsDwO7a3sX92nZk3BYHTP2Uoe1rtpBaBZ7oL9m30itdUIcrjUf0NxTQGfj0x/EdBujKN7koKXGXYBIbuO+j+V4AYyEtYrQUWbe7I4JvOnbnwGZnFldmaHAeXG5IISpHEW11V01vvwI3eU9RjFuH9HMrMINSBZQ1pArjO/gxUQ40+cQ3FgS5R8GBx+j0tk3BASbx3JElECssPCW8YLOsAEDKHbv+a/sqkME6p/L5/6YHjHKcz+FrZrONKQN75HYCnmaVBIH2s/WUNZuBR55AV/MeqgSXzGykQWF8yyFqS/jXRjajtoFao9H2p9pajlM8HaarUSh1Kfw1DsG4Hm7xyhLe8TvyRXc8oeV4lTESzyYjEsBeL/k5nLsBQXX5vIhZ07N/mz62wCZAGF5L9Tf3hbaHeXwDkzSzNQPNc6JKYfTc1LbFa+9uDRp2El67ycgxKIEiKQJjTm88rcMySE93kzVyNqUUKkt77/1mCwLLfKJZybeOggyoAS9QRiLoFin1U2qnxQs2Haax/Ik36Fe3DYY0IAYtEWhCVi2z5pj8Q9oQgoxHI7r6FPzSKHcfozj7ErbUwvSrHDVT4oWbDsduBGgvUESj/3oO08CJ2FU/saW5kiUJX7p0hSh2ZiFIyyM2z7SXQiYwW2C70vAXLB+gxorYxeoj6OWGsDjKX/qVMAGg1So8MIskQK4hOCG+gZTVT4oWsrFhIRWVMAuD9yW+dG2z4cs4e2qqLjnYqAKIM1MZX0q97WrtGsSQ+kjXC00WHiymqnxQs2Haapxq3OepKOimo+XiyRnMG34hpUeRnnBR5hKOWa6V1EC0XwwFKgbDtNU2qnxPoNIv63KfpcGP7p4nSgIulARdKAi6UBFz+wukcyebD0pTlLNWg4TTZFT92NwFU2qnxQs2HaaptVZK56bW45f//lrWM4unzCfkZbrwAGE4P+9ab4mmwx6qN39eBlYmMRsH1+XrveDqzKOHtNU2qnxQs2ISOkcHJmdUZ3o0BzQVoBjyxZOMQ7DmBMdPDhXTREelJLmW6V4uH01TaqfFCzYdrJikkg+ANtDm140HOINCMP8q5pcVDLWcJ8tiHdlIDBHoXtj3tsEtgVvqTdOMwIYrYDEm8g5DcCnXMb4UnxQs2HaaptXG+Hhs7VxOIOOUznMIO27rqcQ5YziHkX6YVpSX9RJEpOVBsO01TaqfFGYEbv2cEW5yJ7G71wb3rg3vXBveuDe9cFRasn2T3WkTKMkOvd/b+nr0DlOHQISsjH76qfFCzYdpqm1U+LQKowT9dzA7NKrup58X0LAXoIzRmhTWYFbdsn3HmyqBAzbeLel0vi+9JU5gla3jPqEevqp8ULNh2nE0blVz5bpgZMIOxBbT9rw3dalNnMzi5vj+j9ElfrqDTBM88cwdu8nEmMlxRuo4pUDYdpqm1VfVvPM4xlV+2/dDzvrzBe3aEgJPPpllec4ediqpwRq3GwOXv72kBBBZcYm457J6jkZsfxhbiM8D69Bv+HSNJn92zsOO8ZfS+hkFU2qnxQtLb1MQOCdXgI3E8ijfgDw8qxgiy7FsFE+77A7TVNqp8UMLko4E8AJk6DZr2QnSgIulARdKAi6UBFk6cPDOsm5I70E5kGNxBgijydeA1Nqp8ULNh2mqbVUC8/+MHhVNOwME1cmgV+5CyeizfTcD7VWZ1856YMop2L/Ljes8bYm+Sh7IDcYdQ+BQhzw+BQs2HaaptVQLz/6bDllSaaJ7Ah+nNDgECZ0kp3ihlKXA/svCGt52xYEoNsELW1IDXFRIoZDSToDKGhZsO01TaqfFoDbhvQ9YVmeg+3gnFW/uFqbZcOM4QAzpxhz6Ebjfm/JBDRw1qbg7ko7bwgusniJOoNNmTRDlWcMsspDVwiI+ax6muCFTXvnFKgbDtOINdCiLhYuSQxddaZm1NSq3VRAbR7QVbIINy8G2QKfkdF33BCOw7TVNqqBgndzxYiqlgheyE6UBE3OCLpQEXSgIshBcgMYfV5Zufu72A73OvMunTDCwgMez4gNYsGU+KFmw7TVNqplWq6C7Bx1HRAbDtNU2qnxQrdXrnk5GFyDVWtU+KFmw7TVNqlmKEVfFKgbD1wwyIjQPb0JsV98+5ewjVbMARU4+DP0swWmZyQWTZ8XQiLp0BAPxqgvUL/CpjLTM49gvTS1g7GN/IGP4bKxCxx7GR/pRj5q135MszZBU2/01TaqfFCzYcrYRLwxI7jVOZ5xSoGw7TVNql30tCPpVHVcqWObDtNU2qn5DFEE+ek/kmndVWtU+KFm19sT3VNOVMKjzBRdVPhW+ZTTqF+p2wT9NDKJQ653wobL5JYTad8XA4CZE3wqbovCvxdjXB5jF4Bhx15+Zwx5f/Jwj4szbymqmVXPeIDSjKmUqMO8gWepBTxV8aWBVpskz291Uh302gT1XG1VAwSeTiPaptVPo6z5SRL4d4mBC94drrlzZOvE31EJKOGjRsRM2Ko0X1MRpYFQk9ZxFTaIPCd5TVT4mwIivL2ImbEoMvqBNGuyqbVT4oWb5HZAf/MSBsO01TaqeomEBL1KTmYeP/6F7PVbqm4fw1OK1NTadKhFNOYo3k06ZYZKq/Ct1RdOlQVVfBoLyl7fCzmhj9l9Nbr+Yjj2C6FfLCUnQReqtmAr0TVT4oVujJqp8WZfw7MwhgkDkHf6oJbBE3ySwu3gv6aFDzdol/kliRQxBmVndVLtgvSp6XqiTSB0qhOtD8zjVHJ9Uosce87wE3lpOqQ1A44AS9fV+II/aTkt5gO3WmVEwe+R7VN7nFi6pmdphIGGJVGKfCuNkm4m+tOllTYGi9HvUnEhpTBzxzZVpLpobadNU2qnxQs2QOuFTc+gsxXKb4IACNU+KFuthA6ehmjcCd9j/ZQfzUJnydIudFYN2wEKg9Lcuq5KGMbzuLC/+9//wTm1nbgUZtNa/a5pWAVl/8qTFWZsubENdnGLj1CBP1bVUQBPWhHMJf4dYg7MNZBzOP4xlekrz5ozsHwQtuOAIRg0SJZpurtQUsgTOT3wwPTIKZVeg1HBMLHQPHPlQWU1PPXCxcMVIFvtPU2937GtEc6Buok73QlvX+f/M5HG6BeFCbgOTHxLGyXIAr2UhtwB3QdQj5s6DVQdWSFRMAoB+n66srmS3hR3mj+DRvlmWsAiXAms2PLc2QjsycEfwiOkHxJtJpvqFz6czA/mENKJCf7LhDzXYDXqweB7ze8uyarkTIiM+g5ze4ddYtP53ifvK+MiCOO6iti4JfeoLoo1/hf+I7rQXdtaLFjmMrTlTqXs5qxJKuf+eh97kqmmU+uIddwbasXbX4AfEFbNGGJ+B+v6wB8A5mSoHvrCIgs5oYFnahDH6teYcoWKmu9/zABiVXzq1/zy3IQEA9yI1e56vau998E9s/12EoDCbtX/riA4L3NezZjEnuS37pYNev8DTTfQoQ5KJiq2VsPPpvZEnJCkfviLSQMzBlkNPM5RU9ODe9ZlgAD+/l1b/f0eqc/KDGU0BEBcvsgFJ+ft5R4SJotYfZMNbPZeCHdofUgVcDMApwEr0CGo2en37jnxiLCmwW0g8uVJ+pVjOjERfRoAxI4I3pQRm8UV61wdEZhE8aQRFLZosNZuDb4lOWKF/BxZW6W5KYBzhu2N0Z9O2dyqpLsi3hseeHxMDIUa1OuoaADjrS7HWRYbCGoStSSlDyJ/mab97zwq3ja6EHQOEXbp/f72zR3t5154ee9yY/VYyEgYWBV2pEQTkAaRL01jjoxHTSx8E0LBlAG4D5A7mInNVPztH2oGZr2NEGx0ePoD3P8p5P3QaUP+oAuTpbm7B4M1zuYrqJx2K9iAhR10Imw+mVY6qFz+jRPaqPXGUHIS4hKQ9T0p70Wj27xU0XYYa5T1dpWJKX1J2v6U+ogOmO4n8ZmxvdL4/Ruk/wJMwPd9cu2J2UW/4NehuyX9HrW11VZ9wj+Bed8jVvt8il/LEuSS4pQFq169UzBmGmC0PKPc/WP0KZRKMxLzX10MyE0uGM1VakSVDAx0x5Tu5WMwsIkzWZ9Mi2Dm1s/wCFsqiaxqxRjewK6ebFD4Bz4lUVB86HbLLoWGLuriK5ZpP/OT/rOqRjILhj1J2dCxAGLCg7ljxr9HmweAwwqB7b1dZfpumULBNvfXgu+a0ARNyqAcLcVll9W6AesvvNdPMfwHVQYc6wI/+EU1VyUV9xfipwwAF2eNW5dlnF7P+Y/odwHN6SY5hvevYMmD8WR5qymkPZZr2H0xCTvxwxMACyqB3ESZzsnsR0pnGbqIFsLfSrnlX7636qDIBrhZw7M9nZSQ6SHovHw5O+nX7xU9l9Pj8KmiZ1syMZPb0j1zRKkw4lLaExjNgeJviUYH3rqwc4+zZKc9HwR8N14R9bvXcvMchVR4wFgMYlLa4PqRw1JxVZ226efnfEAOalfuhzPpDQ25Bz6kSo9oyBXyWvad+PZ4YDxGcO7/UfU5FjWWcx44pI4znj+A5MFWA/kLBDCwCMCR4WJgJ+k3JCbIAq3TWur3Pz0wd06KdrUcx99wy7ktYCRBmSVf23gnEFZEEgQM8YtFC1ADPtjkqaDXX5+cSgEuR2q6AuXyRrRLP4PN9nyNaOB6jEzNKYGxp4Wg1LunaJuE4ESUqI27cDBUr9lPFfalEVQcf1uehWFwgUh3Je/jveyIqSxNDzkl7qGitXEA6/DocX9QkSNLVpB33Xn2NHzt0wmvqncGHeHmqQ0AOz2BobxI8EcYabw+3nk0UP745GHsdOJQR6ZYVhU25ma9HdXhkuF996LwITRN6dLoZtkH/OJ5vxmgGaqDT+rz5s07E8L763KT0864dZgVM1Y1CRZUIXXXNfex73ZgWC+XE1DmhyujqbVohUqCUP2ba4dbi/x8bL3aIg1pQljhc/pxsDMZxCbmRjQgllukBcW3f5K3bV0aE2Tr7vID2av/RCL4sFz2hZCVRIk6XslMguP1hHO3dzWXjAg20+GbE0CriCfF2nbeaB8lYt1XayLCgGaUu+ARYLyQCQnpojpF9VBdOKC50lpDiPOHAhtjYzfF/LFSfJImasSgpQaAlu/FVVZoCvEKF3YSOtQ0vLqKV1+aUsWhASO6yUjUlWeM/ZDD7B3WRJVcTtfgIfB+8NbMv4rMt5i8PeeFPZFFjLpnjs0fJqYEPP6q1Mow83ZsSd1c9nBevc6g4N/zcjiKZHKq1H7pslXYK6aGDeM6/XijyUbEqLcR4fT4IhiQ2YDeqa6gbNK+trwFoNzPm10vUEdyieJ7FntQJkYeuOTHifSp73JmbHH23I0H6U18Mc5x/e2kWwcULTonWAnHmB3Q4RTZA1hzTuupPyq9ra6iHURFv2llhHio/r6GUn8IrjiKXjuWlQXNK3dGYm7KObReGNANMtrL8zIkusoX5k41Nd1M1Ae79unLAaD1GcfB4wZ6GY1pKAX9R03Q+tVa+WkfQiyxU+V5Akb6fHREQIV1ChtJfM+kl1JhYn+MxSicBDn4al5N3Dl9bbI1dL/42x8AzjPi7AD4hm++i/uzcW6trrI1Hbj2ncw+1LDM/a+d/jW88GEoU526CpEF9h2NL4+62Cv1Cd4Mx9Vy8yKvWcp82qersCphL4Pg1ffjBlqpL1hfoMXpTPdKVdezgeEjGSLRyjcPfIaRv7FUh2fXbv/4EVHt++Wz0CRjSH1v3p5jGxjs8ZXDm6QzW7wejqGb72QTVSClseNMYLIJk785xvJAwjMH/wklscyN5wb2zi2pb9QlLgKNZUG4Jb/cAt7zbwOI9Eqki+1+b+T5238Xddrrr8PonlHQGC4qsn3b37DDltOLYA2jjzzXSfh/UpUB4OSzs3E43QxWcf39vgNaxw0cwOyHo+5J9CCNfMjHyHcTqdxp6mLI6ybpg7Tw+5eymlwSBx65Ky9I5cTAyK+kLHiIm6Ghm9Y1IwhK1PTqRvqEBaEdAX2PO22C+wpIBIOuKAuODtro8YF+PmdU/OIuw1p/s/cvFfobPgxrL/3E2fhvtIeetnhq9SS42qeh2XtIH1tb+neuGNhTY3CHQO3AHj2rijS9Q//xWf2H2jy/zIsLB8X4GCOjprznP+ptPmlTMBpSk6V3TnKQ+QI697ECG/ide6hjIZx4l3HHXbFWlmrf1k1rVIp/gxdnP2d+2Z/L5puOWqBxweStPr6H1aVrmSxSEfjcGTNqaSsEyuwx1AJ/bWmvQHbc1uC0RrBF0YbFEcCvG8mIC7IWo/rylSTrm0o2Bq3Jgyct9znUj0sJ0szOtk5qx+3xbZeTGCm5zRsnFJKbZVe8qN9I+P32fsRgWgqUI7q9fQgfdr3N3Oe3ZioPLhieE+2YWpA4IUHRepAxUrs0ojbyhoWd7IrfjP4qllSXWo4p6Qo5G0Oa/286UBxFbzlmsY1sXoQ+hQ5pJOwIVQlRt0nSJcyMoIRhafnwTizKYFjn8kMPENn+GYixTIEOPoZc/FTO7MAXr+5mpdj9PVWKa5c1jA613MbKt4yWhaziqhBJnV43UrhKh/SBN0G1Njh2w+QpduXmamJpvvWuDE715MQFpdxk/Bd40QQOABxyXPamuL0oEABfViZEoaXeTnmixWXT48TLRmtio9J2xNdrKCqRzj90fSjbPAAX6RnkI9OXV6HwxXvvqMYAxizPRNNlHs/LMBWPzMt36mMtb4HFMj6Tw+BWQ8fv5MsnhVFgL/YheBFiu/xu6fsCcNYrubfq4uMmC132rpcn0M7Dd0V6zJ83bjMb71iYfbrDJiQH8sYECLwIeFBIeivuY4M9QPt+AGpK0bVBs8jmZqek1KHhBuhOy+YviBYQ6L+iPQqKZ+jnmA84vQ7jmRNXvDnQEwgeoFdPpp+jDOu03YjPNZbKiNeN6BzzRh2C6M7eiA+3CWf9Ip0E8x3S61H5FuPv24ChPPu4GiGq4cAwjLQE9VBaG0iZXGlJXtXtkhJqnbDIq1nKbcfsLjXxHvRMm8bBW7WH3mBP9IjkM3GMziC2asJKCcyf75aiYzIrAaqch2Y5AbL/5SU8CmVjZiCM6VXovSb5BHFY2L7uxqCoFD1Xdba6nlMahO8dtkJBN7zw/KDH2aNljYeJSKTR4RGWAHCyqU/1ICFpXjIGU/0euNg1UOu54wlkhsIxxcN2hFyCo0d1zyB+FtoRRoZXf0tbs3sWNKff92iEBvzh52ILCMYzODTZwKiObpEiNFFSxzCnuz0AWAaCkrG71bCkRf3rI2mgzXPLephEVxbibG6Q8jdizxe06aPJjiaWrPSPxTgpU/M5iGU3rGPVwobVuPdGeqUqCrM9fq6SEquBYKjpR+zYzKG1GYQSNWJ+A//mcv5/jm28FD7aWZIArKxew7RO8ymjYye7FE+Tw2dlmJyO9/07nWccErkzax1PVVUpfG0z5UutLFHhHsVflxj+tIPfj/c42K1rl97WHQ4e0TVglmlOKsZmiDqmhHxV687Yv6CJ/gKwsxrYCU4ie1D1PB8Sij+JM5awmx1zqs498Yo0YTe1AgmajExA/Iuqc33zyN+iI5lkkQHOBsBufwTcTtKICXqO9G/p1SmuG1xBTUBPrYyws4XcDAj3Co23zWicEzGZcPeZVfeawpIwScETdvjqvY4I9b6ICTldtF5AwljoWnPmN1XqQZel1OMVvWhxrpw0O5BnMK5fzmoZrSsPiq72YZcGASVPMzZn3wdUGhGFDeaQgmjZiqm1ahPwyv+rpDHNRXliBXtQH7r1rzuw7ayINuzQ24bz2macjRE9/WUu7cGxE3i1RU3JtQmZ1zMvLpiv7+lxj+BwHlFIHanvyKf5XMds1JutI4+zQEwPSOPcnu1U80saa5xSkKsp5cop/yy/v5goVVxYlbBjJZh1NE/68fyLUVYdtXiEsV3zu8d6ySPgdT8p2Ai7zm9wIOUS5VVau1SQHeo3OSOmEufhy0nwgX/aCNfNWJB1qIeFFyoGzioJFRRzCqfrSOPs0BTP2Bac5mD4wSl0q1W19msXLqq7DVXdyxs8iANmzbH71AGzrUCkKkgBixS42DEpuoR/uNNdo6F5Owmd7CxxatdhgbsJr95Mkv9T+MZENmexLuDcgkuGNW4hQVqGXCJivBiHNT/bSGqNF2dPZKwyv+ncCRKgJqxBTWv9yNug3nlVcYwd7t13MJIiESTOSe63qRu6/RScBF3nvgtuc4iYZcGbsGgxEpqyot6nukH60jj7NAL6OfprYC5S11Dky99/Jz6hF3nB7sYr1SapJe1qFhZ5M7UMAPnV4Nr9eKtKmcjFDMOmUCyzqyubRX2rkVFMAe7Yx1TNcmk5X57IgSWnpB4Z2D+oplPNhawoHHEZLZ2E8cwqcHDYb9KZvDvZKwXnIIBE/BOFVf8EoSvVxEOQ0x4R9hYVdPQpvcwRPZ9fU0RerxEpjdN0KCDjAHFxX0MNXp93PstESl2sQ5CTxssfn1ePrju5Gu31gjn5MfYjUEra/1dSaZyjv0RiqtKwcnZnPtGMDBO8AABZtFMg5MQ/JwbldQb8d17oMPcGitM7X0p29BKC2pDb7/xnoA0mmCCLIhrSb6gBxj0Ye5sKa1mdS5+wke38pGOlxpN3ynHEAllkNyXFJEMKO+BMGvHczVY+cvJdApCbsWe0U60cvx11oYkqUcCnQdBH7UdH2xBKDi5vxqs9xSvthZ3NRTOFHMEUhXPZZnf7xkyr5GNEZeAqo80Z/Jo7t+ACEU7LvVRhCLUlqgY5hjtRw7nzbK3ZbOsTEGpislPJQckt13ziZwBPNw1Yf2to9qI85vs4a5bagcd2alKYsqaGSLs1VvTyUqYp/hCg6+BCF5mmljN/3Yeup/eXyK24DfLdY0eKQp5wXi+q92cuQTn4Hm1TGW0qhsgDR7neuMiceMCA77rG1fPhIM2pdwl4+xKxWuJLls5E+OUqCvEm7T8WerjfukClP+GvjKhMdog07x6gMf+JNMqj34SkjfoD1KA9JXz66no8xyyuXb1fzg9Eo2VGBibRQGxmqBrKfiwJADRVDdvv+GpLfIvh4p8oYDaCgo9hPbnh8B70jcSsOsvOHOnRAr/x2vo8bV5AthbzW5vbeQXbo2vgbVDmMFMTKaf1fz4i+oZvKqDM5L7aMhVxGsCOEitCS+cXRoiQKHc9PBOqAmmySIyfp5uv/fiZwdGuT9Uo0ZUatgfuG0F1kesEVnRIQgunayf67XA5dg/6UlZY/NBFupWv2gyLc/9jVSy4SPiQ7WAgom6lCkfblOytsIaQvQ5TlwoQ8H91u9MHeds1w3XtN6xhxfR1LZjDg9QHZqZ2Nw3xpwjP7uSPQMrM1bCkZfWVqBheasF54V+AiMUVyeAYeiksmhtj8q2w+WJQrkE/YP1HmqRX8ke+yB2T9kksx/2W6J2cEJkfFh0IT49VdUBQVLUVesEQDu2yl4d690i6soRhb6+8Su8NDcnCk3QfO2cDWRZHaKW6zq6RHeSwWkuo2UIjlu81nIsKChLxhi5guxs/uZNXR9PP6dT5MhV/w/DHuWCwd2Ll3WBmeSoWg++K86g72YUPp20kF+4FR+yon1vVjMRb3D7gYfzqteqiGKBXAIXfAd3YimoFPmoBr5t8brqYV+YkmRfpLQ97KI2qqOd65+uGJPRP+ULxQnw7eSlNeCIsMdQecQdcu8CMF0KKJxJrySYjS/mwTDU5Xr/V8piUqjlIoVb6m0JvjIvFRlMuh1RELST7UekB/xPqUVHbklojIv54YoHWcRVA8MFwMujy9eR5CCNW+z8vTe+Ra2gygEJyUBHThXDxuPRMoLkCfndC1s/0Qc1wPvdvAedGy1fToHvdAARd4cfohJDD+PFhOrEw4QfhxfGBTQi6hfasoP+XTwJMhCMEzBx0j2/9Z1kfZ8IJYAedH4Q0wso/vyT8SKrajjafCDapvdJgl/TpIgTfOo0VDXpoVZ8XfUZ4MTsVtfu/klFYz6jgAAAhJA8bbKOXQ7zIIr8gKBx6W5Q0Rrw9kmp1W1+z4Vkq+/t/TK0tTE6BK/9SwXRL+XOhYuQ9f1BteYXhRNE3je6N0piXQbuPv3h+zZknbgIAvIp1geYeRXijz3Bb1M1oRyullyaUnwOrjg+GvmIArzP+is/JWatvI+SJfhmcLeFx5U2hWYCwLTvbdec5O98+OlA/9PqWGcIHESDzqQB9viMlmzvYw2Mq2D3Bgo6WEOsasJtBt0Uhod6V7Dth2nZZ7qJ9jKR9PMxyw2DwhsC3Xjyzo2q9Cqb2x0pw959rVJjB73W5o/zUCauVYj1xufmRe0kj0/UIBTQg6YVQ5dsd9zdU9dVMzW0nHo2aKA5d6pvgzM3DFJPPJZ54hi6S3lcT+8l8nhAS5gE2x351Pcag8wIUwG5rrwsBKYEYO6qOwtOvo/Ym4ABiflD2O6QH1JsGipEmgC7pRURiMiC51DdbFT5nKTjoI5lFtIhSWyy1PVKKgRTitzZnkxrZOqokbvPsPJ4ICz4DpEKBsiK/ffEptKZmYcH5HKFnQSQ1hE4CV/V+piVhIo3xamhbw+ZJSeO/P05uzcVSsHHayVjakvC5bThgAABegHDU/lUAJCG8YlNK9k7jOVUsDhsqsAAx1EQynngigQCX7f5HXr5WQH6sX4IS4W16SS5QI6WF7COP2gnc4+DaNA9sUA3JxUUWHc8mKUVAUDAe+LKpbC0LrcmMt5hSUfqFqELkmAnvKrncZiHfzWTJvd1hqekD0WiU55AAwqsAD2Ksg440RukYr0aBlffbi1G1+t5la++7v58McobFVqcqdIBweLdZXoEBuV3HmaeY1WGytn2/DjJPp/XXgmMUgFygnh8anTKpQR5RX9FXTthp5EOcOJHA/x8KbQXlWXhg853r4Wew9i9FfHedl16PeTKwFHLsR7uXoUccpbB0P2DDWWrzAJ3of308qh2V1mtlQ8fpizgEfNeRm199pZ1mkdvL5YeaDaK4P2RUgIg5vVFwG2CmIs1Immuzm0rEAUHQzFJT1scY4dpVoJIj8iFZKYy7YRORh8WtV8FxGsaNepbI/4TIDFO0NblR2lWRl9BvnP340j/h5UaivZ3uQ3uWm5yboc+O2bmT23B61Av+kYzhib9FBrWNwuVJ18BmlP4hQ+X4nu8znyfH2wvxZLtI/Z2jJPGj3AnP1xowpmM8E+71S08VvW+GBnLrisT4XYVlVP0maa1SYCcYUPJUKjOvnQJn5AXwsPBzWOfqIZbbo90PrgXuU6+quS47SzZu4o00FO6QcUMkRYsn1Rw5K2XUBB8VYGU52GbQ/6usIFE/MJ6+BgKncjF8y6EfZfqFvVSvDY6L4k1yS8V3gPMiLH8a0X1QSk32O/D9E7e3ioCrNTQxKXkAAPaIp6VlCAftA+cvm35uOWQZ5NnOq4OC8MhCJ9tkRLYnZjVyRAdjmd/Ectd+oc6Z4E1IGXl2+fElFL6G4iHQXrkgYhJJZXNvZTRkjPxBDLYvLV4yh+womplPG31eB/Ci0KG8hj/Fp0T18Z7/X09ukYZVrj1m/Dq8oqLM2ie3mTWmEexPvVEVAEViwkZPKuURjgru7sstjO2z5ls4u7A8uf//xYWokgBRknGLoyJL4qOgOLId5vZIueLqs2Z/78qyeA6k6s8hbjwYPNqFiW6AnLXcJYm1hIzvYW8q4ygcK0wUN1qT/YCu/nTLcNMVhs6TQFt5AWrW8+ISuzXJKRrBtL2KckQHoJnSmoW0e8NXTnsGiCDNHZ/LbbOMmz3Qj7g88AB81+2CkduJvIMSdO+uM43ja2POYTn4ImTuDWp84yB5l6ckVlpcKob5djR9ypPghRMmegPSDXj3tkKeBuDZncxX/EulLDQEbXmtWJjvPulCqBT/oT/rqb4wkABd9OPK+Bsk+3F8XtV5n6GsdCX22usSaaghZUHJneCmifBGPpZ25QLF+hWOaKKJ05TMdQtGNronA39P0BYr8iLXzVi/klAE/fBRXP7TnAOJF944//TowqfArNTk2p+Q554gRPKzQ0iPtOs7FhXMChudRiktJviKc0G0r122sI487Ei3WsrfKR7gLaq596sHSyELJAJgY5NhfoXdCSlH+H/pbKrdX8K5/uJmpx6dM/spuKT+Ln0O2qOSY7/Lw7wJf9v8K5s5+Maq4d2Hll+kmwyg4OKstRtxIuNacpH0+yiteP1mPJvomiE4d12f5XDwmrGebFQ61QjoQNSnRNfhvHAjqYQ6lr60Qj66ajqdDLFmhkOyUz7r4aNJlU0V1dE1Y8r2io3744uVUM6pRYHhczh4JiQ/pU/tMj2jPryGw5v5GpDaZ+wFg67QPwApQ1mArK4Wk8ywyRp43RwiJnp68kY+N2JR3mN191yzHjUw+MgzDm7vm105NtDmWFzGK1VvjDskQ8QkT30PMmNsCHa6GStbbxxWYMGw51N9kel7A1pcLicxgTghy/QfdLmJMSVPxh+2FYFEx14JlZAVw8e9aX7AOfOoW8yVnJkCwEBGx77d0eWb8nnl+MttW287n0gGKtC7w+Upa9KazvBF6pSVMXFCGdzqkYjb+HbsaaZnrK7FmbewmYTMJl9sl6IEk+rDBCO+DncQ3Jv2P0HflXIoNk6WJDNbwpH0Jg+cLzCiltso/LXJiA0xdAOaGXcvxP8KaZOfX3qRao5PdRn750RJBpP10bByQA1vbSApWqVFkqwWiWCKUXQ1LeLMDAAAPlDfP16oBjMRz8nscY0hxebg+bu5cjRFqAXlntbouF12lk9YbkB0kYCmPIM/wMGP4wXXenjjLmZC7sS/HAOOyyFZyjWAGIf/8+vV0WnRZDCUnuxJyXUyjsepLl4Uls5gAAPpKbsY+iwTnTzjjMYnk63Jlm8Z7P9txANcrlBNCSJxVSazKfJTFdqIBvPNeKDof6jLWNFJ+hItHOmC1HA6AXsT94MgDTvcESsITp1q2z8XPQwJm4Gc8xETHkM99hDeF0MA28fDWZQNSD5uImb4fjwDJpluOJ0kjnj5OITflboxfd3UfGE6TmR1azMA6D2Gr2Da04bT2IIIka8eW8fMYv91UsMaREgQoA8kAKtdmACBzfccveIVJZ0pa5V4DvuMUjEGz49Oo5Po1Djr/ULerlIGK+mDbgz13/hUK0mmHC/FWqnq8hf1U33+1TEwlaOhJ4XiDYH/dYiqMOCy2EIWtu1Ds3wV0peFow8F6e3o76Nzy25VNxqH8sZOVjK45/IUw7J0iVanB5Qp5lDpeUGtiqA2jgLvH1JNkL19j+U8GIIVU2uoMAgQurl2ymEo9PrWK93tzf6bQEmmp0sprWlpx+A5e+QhqvucUEC1cKk91/rGd/DJqcsfxYK2ROzfi17C2+lK85T8AAHg4ymhqc4Qj53oW+NyiK/HNItln5QWIw83uo6JEwLRVLSa8d8WUELfTa4Td8skr7ptYZkwvYTm1Lozs3XlomrQY76eZRwGDXQZp8bxMlgDKPV/FSbCqPuhhQoV2mekk7GmQc6zrvX+Z9bV8CZ20HYjZ+4Tu7MLoU+7/k1gYxDgB/RauGi1NMova1ZpJ/c+IHPOZUTsLRkQ+c0q44+TMvkv0ns/yDx+Zvw/7/7/sH0GX3INsXHhKQQmu9yHUfvmcc9b3WNKBNQJ1Cjj+TWO25dsZ3LdvPY6lfGzO1GjymSj2juDTWbgemoshAvEMZ5fc1NtCqX3Q2n8YemXtZ9qpJv27nezgQhRLeZfWpDnnifK/n2Ft/S43GcNhWwS/yGDeOjMkwO3JztnftSnFiKNMAmAGykx+lvUK6dt7BU/UChGoa/QignJXL+ciaJ/+jO5bCTsz7HFGgx2JQkkb1M+xp9mAAEUlTQJszgoFRl3Pr4OoiTKfvk9qpEW7bqQieRfe1XHNVdjUzgZMmDtqrcfnHxKfYBqhLZSTbIA433dp6tSRFg8k+4MoxpzpzX5n5BMjkr01UU1a7GjQygxme79cqd4S6yvZ0sTBHaweHLdhhDY9rasffq+4dCvwRbX1n4r4qygyCKfjhD6DaoWlYgxGlmD5f90X3dEBKx4HrBEoG+wyADTc1jymm8T+ca9ZqWhZLb8AESpkPz4dWFEBre0DoA4TmD18BaNzqpsFl+lPgQd2MrdKY9u0wxJcyoi5Kqz8yY5ebcUcuXn4aewF0ecIamA30WyNoXuKh2sr6cCIkVsXgumODCYGesL5Xt+u77KdX/MAc4sZ0YrZF3vJYTRlozjA7ZKIf1OLzK1sUoCn/v1EACuGn7PNuGjkKGwLpdhStzvzYU8THe7asoRNtcRLh1dIozEnI62KshVZkIrpa+beu85i65Ij1xmW/+Fd2y/ZcRJvUZRHxTM708h1+MvAKBjn3dPnWmKs0G5mY+QeqRJ8QEo/DgYh47NgQ9yAOchAed9BzXc+AuXVaNOLlAULCj/hSTc3MToCsg2/L71zNBdVkth6Ts4NJ2yyAk90d/jOBfM/TDxe8VxsLD9uDRj7slCGRn8Y2m14y1+c+QCKBzbjQDuMq5uZdHj47QLHbNyE4a01Hcn5W/N0fPd8606hkX5Pn4fp6RYi26om4nLsgTB0+gsQLsb4nJmb45bB8NSnkqGB0/hJPqJMVDXjzBJr4ALcId/SkPk8V1WckNcC1ZsgqOUCRHXx5PLNDywlO7Q7zw60+dX3bgurB4Q3OzO5mAQ/7xD9dWvhYuyi18ej8NLpUjz/8KXvAF8doU9VaKY31qqxc1c2ns4QuR1KqJREXkdh0V2i0Nx31I2SXADamI+2Y9Cy0GWWINqA72MhxvJsYT69Roz9HYFASv1Aeqta3KOYMT9r9soHqqnyqtLBp1hmV4bsF4WRWz1YfPb5ZJSO6EAAAAA1q5s39AVu6CwlJc//kAAABLKNTMXXvJGpLVUz5zwQl2zbTfYHE26Zfu3dJ5IzlSJqhisEB4UzsYz0WcG8h8RIcGbqetB/OeAB31Z8wtl5VADVVY8rKfAkSDZFrYYDT0If8HPyoREILpxRedAACWJXUT1zr7TNfHIUY7vO7uoF0L2pfGYBAcg8xlwgbEIG7xmpMUT8RylunXx6RHGlBwoJjCcNOWWbyEQ29XiIVh2VxAuwYyWo3m3Rj+OOXTEjXKJZ1wI77Uo5ZBMnndZZ2rioQBMvlxo8oWmui2HdLhQSMgk+5HN6eFE2YGcTjHs6ttZYIGcf9WWlNQMxoSs/3lgB+H11n9nHqVDChVDWH+QTVrE6E35JrEx57S95HFZalakWSGlm/EsfYOjXWX7NYJzVpkqJl/6br6DZt19TzEvG+llt3BgMcg+Zqqgyo+v1a1G3idKKJ91SVcqMH9xeKJ7FZyVe7xbbLERl5YbOmZo5v7S20TJhvHewMv5EPs5ND9iDav2AcqD0VIaPe+uiYc7xga8kCmooBxNfJNsBMtEoZljd8RqXTMYXaDfwzOVcmkN9DFrPzZVeVmdv5QtjcuqZUgpLv9J6ZI+7XiweGuPuU+eSgjJqIJoXpZNBsbzvFrwMh+N6g6tfuvx8ZefR5PxqB9r4CsAXb24O4AAzvDKHTxcAy7eBlX/MFW5bpGGHJKuZa5RQJ3nwVhtIs1+m8LPikKk/wixUq72WOQZcYg1HbCruwppdNpCDPGzjocZ0jNEHAZRm6BRDdlRAa6h+0fzzgDDtxM5ZGZ5GNDaWegS80g2KXqf52zxcI1K68TEFHYI90ma2cwFerc72M9tFkhUkmPwJGOYa441KtGqygPVkKGF7bsWFyLobVLYsnckfxcsjJppra3/B8bOL20nlKSzL8qvfMIpHGcOi5Frc9ZeV7tDNaQhAKesUYLsP6JV55FP9IBnNWCnCUqDeOgBHUxVdz+1T1r3iE0U/eq1e/fyFUiGJFfSJDj3zn7pOcBT2S8dom7F17dnnDpKipCqb4bjgWIgOuwU/c1q6LmUqgkIYUQwTY7mkflghjmRCliSF06g3UspCPNjhhoAxy2AVBOLzXfXbougz/JUSQV5n+pJ8zZ6KmDgzJX8r1nuVySYpbcCAA8rBX6cxirEw65vR7oSaPeFAPzS7xWrH8WgPERhvuPIEEWAKRxmuOqrtmQLlkilIzxdRjtJ+ZlxcJQRw+0QqC2zxt9zzAziiO8GHfmS6YBDiPz7RukVk7M7EWARX2lkZdT/NRtQiIMokkEpSEB4Sw4n1QpdCMZKu5aQck6xI9QO8fCMiI496XPzS4HeqNCTjevf5ugylVvHPyrbuidMmlPIS7ee2kwNty4UGs+UZ8t40A4ZeL+bgNtTabpeujXDiuchV99m6nWgI4BvYfu5bVMUIhto8HKPFBhtwLDOm1R+ZQZaUHr5Dc7nfpMf0BBWReABl5AoC1N5tanfPS5ddErCGkYynKoQXdLAeuFQuY7s2JGqHnkbralOyih31UwQ+FpbLZWE8+bHsyVjYl4m3mMr4p5pdWBF9DyVds4oAu7/QrtmgIsIspV35o3lqkDXLK7DGrhWKZg8VNlxR7ChamXG57rU0DJeRCxQOO/M6qbTlxSvMt4t8f4O/eGEVZmPIPPmKETHzhIs04WavJ5yEpjOK+OldH7rFrzEhZUgUVHCQ8HjLaad7ZLpFF08yIl02oq1S8aB/80ON6kNfYwJ5rXIWI6y3gynpZJG101205VoGa8xb1ybe9O+L0+xZg/shVJrhxrmLno0OrGGKBwDvxtzH+hG+ClC3nKC4BtQxkpRDmoAYmTgry+dxqp2VDsBBewE2AUCW+qTpXA5nDohFf8uYeDJhXdIAIcm4WloCZbUBzfJt4syxYljPXM+pywyVzCTYYOGYiuShT1w1MuECQvFyKJRQNMRPmJe8UsYYROJHEXiqmu80z0t19Es9zuKk1xUNaJPnGrg3ywz2YIl03rUYR6GZhQ1Ct33Tq+hUTVIZgjFAeMTKaFdnCUP/czt5z1JvcGDy78aA0Sbfzs3WpE4F9gyxCkywAC1cgnglN7eP22DFNA7ZQkwS/ATmqflk1btPEtTsQ1DEb7mLH3/HVVWSBa4WCb6qUGBNi+PHdBV/Xy5PpjZmgGF1wTqaUs3i703Jb4stHeif04UkyCuMIY4wzPRNBrAwealdOhnjywB0AAAeGrm3v85Pm4VOcgA4+r1xqpI4NvbYPnypOJ6sxH0g5mRoyNJjIV/Ce2SiS+QB0rxd5siABpm/gAAAAFKIACNf9WIAAAAAABRdfmVqDe6jcdp7L528dWpxHIjOcesQAAAJ7a0AkQ6sAAAqWVCMy9A7LP8zSEbDXVpjcCveF+hACzQGKyk8oh9GAfUbZX/1OLOohRA6IrVsgGkEBAAKgjhtnxp2QIgU/nNASsA4AAA9nmDtgLnjRD+f5A/h2ATbQfWOl6qDRkGGhx8Tr82nR9UD/UPXRIdp9zLAanuLKipQTIc0uEAcg5azFTHCK4gW5sxKZbomzgCKXsBCZPEEeboD812mA4UqkKsKBssyrQgcAI0FzpAU+/l4AzGso9Js8MKLtrFIrjmq4g4JaE7GgbVgzXdXM7rPhP33x9ShgoYKojyTNO2U1oa6AOUC9aIGoSChWwubrm89S4LUQ8mcfRPphuUzlo4MGAf0pw9Xqi5vNqgAYqgRsMnmcfmNbr9n1EQUY+lIQGSZOLiN/dF73+3LfgPnpIaJshsL99H/dIQ2dEACxEO2vpXejriG60D/1gSxHXdi7KSAIDOetNyVYAUQyEFnGSh4FaZwmu+L0OeMZiGOYEgEkA0LXbn7Up5Vc/wx/DZIITFT4TEhJ2/MOdUCJqnQOfjOhaOEqEd3lPmA7zzfbpW7v3AAp4jgZUTMyw4NC+N0ScjbEOVWZYfh9ONQKadqXNrP2HUzE+fLHwF/KAH9b5iIzTwMN6AgYzTGe57ek1q6tr+/PGeYIgEsvyWu54zh9LwpareUhCz7Xj+MjJrCsqNigvbzrGMCuPaIrGnoUp5Pf6mG2AXvCU+Ah4TXVnmnsIiZYQcpTdqi9VoKRbMyVhPcPQwajaMfwscXjxIsLe8LFDIuJOIBGBCqiKB55KOn9DHq6gfIJ6hrwCWXmdJiwicU6yzfMFq//rLN8oBsZtrp97n2m+8ZGuDnBZpq/NvpYI2GK5ZlxRUIfzxwpJRVr/PVLCpTPybMrEDm+PwjrmPeSdDfGcEvs14fwEqHkcyALYH+EUglA4W7ttzcjJ2UqszWahK1/E6ormaEIr6LwbRdgRXh6wNTTt56238jyna97UVFm+QVxaedhCicD4nu7tzIUlF4NRNNQf9BjjxO+o3G3iLxBBvQ2iWfNO6DphNpz/9HoVo3VRxlwMH/hSvoGVAhdh39BGy6kKL/3LKARwyOJ/k4h5QtVCNy1B3ACRxjeE2BK/mLoeP5b9zsdN8MuOdwWq7OW1QnpodlAI/T02pY6bkOmF/xOqdTphfMktnLGRkfz8Jx6tcUWis0AWhKJWk+okOnW4rNfrD7sq8P4GeplKQ4diH8GkaBgjp0DdSFDm3FBX9NY++8TjLbHGvGCsnoCMlGGnLQmLvX8YV6hD/VVIi6CU3NSVf4skPMOwr1ZOzR/Jw2miF1qL1Dv4k2Sxcuh0vQqG8F3ceN6+Ns8rz9ZlnASrP0uDNfAHhjJ85FoUUWAOMYy7jpcDFlOcv0jrucL61rZAOV0WP/5xBh8PfTaXVuIpxHK98FpMDKzcQoUgsubxhE3L0db39kd21JJwPVzwUxf2aFzc0Farh5n2bUaWaqEqa5HVx9KVTX8gpmnJ3Ju2CINdszA2K9llFb6phCMZHbD7USNxy/vdtIODWHnrSuqszUrGm0zJ9q0mcgNPMc/+IrpcoEyKiFz/gYKoc1LX30DO9N5cFwB2DubFZpZr8n5bXdUQFPe3jBz9tCxrU8/TWuvuI+Tduq5AantZ0eRJKmE7mTwsu71hz9VZCdeM3MAurMG3SU40OcA1iiS9i1+BnzfI3igASR0+pnY5mmnEeKYyMRPyeJ0Njzt6fkXj49JpMtuKoCHhyyp4NmDGYOnTRsiF/um60tP5vLehmRsftrJKdHnQVSnFlwjPVEuhxpLc38NLpfeVJvs62fziBRZsxF0xj6EFSppirI5CkoxNfeGRLxiVhI1NyIMHQLCvHcenyHcFeMg9vpZilMv5z2ObIaF2y2v3mmhuDtRS3/NziGgGGnA0Wqtm3UxSoXhnrjTEQIXyJpNGVoSXCHq7j4f4NpewviF8ske8kMujchme1+TARhixTE+kNso6OpAYA2y8FGyj0mGKq19kl6yBOQV0jbFB19FIOhaQNL/fOE8IuJgoH4/cYfpcBJ0i4v43vPpodWLBt814mG4k1G72xA4tWvc67tE72+2TYmvxYEb27AzQzTn/AeIR+ZlXtRdBMEPsJVL+Jiu+1p4KctLjDaa5oQ2sgjUPYya8o1E9KWa8EJFl50gNJQmMj1nafzGYj2HXoWyUz/TQxIfrscP+SiM2InhRXBeE5jAIoB4SwV6a2h5sugKeTH76C3RnTis/uXc2sCyfTPQ7dXJdWaiYXFQx7dLuzwKVF7rVOzlUocdLOKw0CbMHcAjcHhabRnxE+qIOG3u58b/yzHIZPlnyDJOTmnfPDgkfTevMl0wUdLRQL4NQEecqRnNnxUzW+ftvDA/EDJ2bojQOJSV9WBVHTTNH6c4tgZR4b2bys7uiYsxgkqmnUfQ4ZacyShj4AMMtpoNycce/ZhIGE5nLN7drmAEe6Cc5dK/QCgoi3Y+NHvCcX8zlA+zc9omISFe0JBv20rK9LjoTX70E2QcHVAGaIjR+18EJg3F8Zw4L58OAKewC+1HvHHSGH2yyibQ7EtTm9RYeqhBw+dxU0wFJ2WX+3Fs5ROhRQ/H9GMpNM2dLqB0MNn8S6r2RM/ofU8Zml8vJIw5tGzJcrSdKPjzRrffNHWydvTSf8GEO5pWeP9rqFcvSy3bwSpDA3Er0xjCeu7vStoTnmBRY+C21q0blWxdAVQFBuoWsSybomRgnfWsAZP2E59ydpK8o2dXfqKWbe/jr0cwJvZLM1c75arPdnnyOAHUcaPdZ56PdA/dpJ8+aMxjMWpcrUhTxLHAqXfcHYUioa7S0RA2Rlm0v6X2pHsY3T+g+Dzz19s8yt/ND1Y+uY7kPMqjhhXUFqMCHVDtlhB3BoS/jmpYVsgFP6McfI8nGjqzYBcUHGPgZs1f7oWS/NQvTkh05XTuhDt6+P8q2Vp3NINWInjuU2rYJznmwY1Uee7Kw4OwNFNJvVMP/Dt6uGMJZ5DNzYivjx4N/T0LIX/EWvEXyxqk1qQTHy7Qcvxx165NQ2v6SP6ZoV8cWcE4fZzamy+2kn92KDAZqJI/xoZrLJcYLLaxrQaOzeaT+ytkuvtpmeGIp5JZzytaYxsidUSsg0XfhB8m9fHissi7U3e2uoEp+G0HPdXzX/rUqr5eyZk0Sh06YaTNP/83GmoLaEefIkJnoPMsdtHzceF7MTyQdGdkYRuY995/YuTefz1kuoweFeANjkBgdFDNgXgN2U4drXygM7Bx1KfqlLySgFNpikk0QJ7Ab398h5dviW3hi94F0ORSlYz2OnXFMUc298yL0fjuFEP2o0Cg2IChXxEK6EiS4P63E4gRKAkpIl4LCMtRDRa/iNKL6ftGqiyxhQGTE2Z046eDhxw3i0OuGttoKsgI/ftTZwLG/WCZZAAAA=";
const SHOT_CONVERSATION =
  "UklGRs59AABXRUJQVlA4IMJ9AACQTQKdASo6AtgEPm02lkikIqoiIxJ6MUANiWdu/8lsyqmXdvZzoFxAqP1abmLBT1zfHxRpuhTeROdr2/+J6HLwzUnz8ujsqPpMz6/6j9k/dx+mfYE/W3z0f2x94/9g/33qC/on+c/a/3Zf9p+1XuZ/tH+u9gT+qf53//+0v/5/Y9/uv/T///uC/uR6bn7u/B3/Y/+v+8/wIft1/9v+l7gH//9QD/8ddf1K/t39m/ZXzN/rn96/vX7Pf2b0r/Fvmv7r/cf8f/pP7x+1310/YPzv5S/Ov5H/d/5P1L/jn2V/Hf27/Of8j+/e1P+n/un7uf4/0p/MP3f/G/nN/avkF/Iv5h/h/7f+8H949U/+47XjUf9r/vfUF9Wfon+4/vH+Z/9v+R9xz2//f/5f1G/TP7t/uv7d+XH2A/yX+tf7r/B/lT9Ef8nwWvUPYE/pv+Z/av3Tv63/0/6T/gfud7nvzj/Vf+b/S/AZ/Nf7Z/0P8b/nvz///44a7DyU62HY2UewNt2P+Qp9jp+XnIso9goBnWYWidyY/tDbsf8hT7HT03NreUYxWsue/cU+Zcjal9QoMHDKQ3xju1ftqjwt3mkGMrkWdUj72/H4pUTEMQAUhB0eAYRMDNbKuj6loZvZ681dIUJPUNqV10+DBEnZYphIS97ESWk4RJ9tEfU1XUYQv4UyHwzB2fwE+O9CQDJh3+Ay5ErsgBZcvAG0Vhu/3PVNDqTVWiovfViY+Qp9jp+XChx+yrM6CNgbAOb7ju0/5IxQAw5ZtsmtApxyjT4mygiKg1o0NqV0lkRJ7Mts9gDZUowCGqxkW4h8Yk7Y1grUVRFidKJ4kAD1KFh17THJoee6EEgsNL2QvRAm1Kyy+6rZ/AIfrQQ0bIzbt6GiH+UUbUrqfiQu6gDVH5b3kensElXupT2FfMHpBsRB5yrXIIAROn41uLTpL98XPR2yHpwwXq7ptDxYx9LW4p8QO71+ffT7mp1RrrTnaDkgQC2yBZQ50YhGgkqytyLQ+cOxhToTInCcnno7LcNiyXq+P5sO21s8dh0X8SWC6L3yIcnVcji0gVfICKQG6R7mMcXzAesEj+XPDMSlW9kske8c7mpoBF+yhUq2YWuHnrRJuMkN1uVjD2xJeXD4wRkVA7AwuQHFobJ+R3v4DpVJSNNsFT3pQ4m+B4Ekf+aAp6ytGWrAg1owVJRcFKEqdpy2FVAGV8EUAfPJKEOVzf1wHK205c+xkcFV6pUMIBhUjIVI1tTpb5Rnv8P5VT4WWxZZn3bWlKo6ElsrPeOWlUmuPe2WcmHZw2BtoDsgd2Erhq8rvKzgSdNENc3uwIbH3ot6Nax54Z80zbevHtu9in9pZzI00Vbp3jX8o0PQn2LmcETqgo1CA7170ZY5G8pJeDkrMczZHmwsjr8H4dissJCQx3gQP+wYTSOgYgG8ifCDT/TdnEyXMLweqdwj2APwbqnYtVhhvLniVI8l1PboEGuMMY7eb3Q6K4pLElT/n5WeHKgXCjMr6O8vX+1ecn5UlOWlBxCzYY2k9iapdWjWv662rsw5HSMOsSp4OSbR4kJZjJXVR3hzKY6fmYsS3ftG6wKYJwjbeFOw0XqlOe7GGemSVh80VXi8VXhRmeRhKmFGNfrbwweN/5FiQTb4AfdLplsuyGrCMoa146JePFidAddK+FY0bIzcE1o6um8sJTv9bNcTJcRXQlTy223mw5vQO7C/IqfTt6eoyTLCsjFFbNli377oKylW6i7XnNblY7ge/UheEHTvENE5VvyLsQKd0iYpu+C8pcj+9+oX8Z2tzdA7jb4G6qBErnvad8Qg1TDRhjMnWEHTGg9YxSm7dXlaNhOeUkGj/iTg3M/8c45Ir8+SNBD+cwl42/RBmiEzWXmAp5ZMgh1/d+CuWzwR6KlEoIXcpkQcqIMm7Ubz3//+jiFJfq2mIHxedbQdSRugX2fZ/s+WOA0sYxjGMYxjGMYS66NdfEeQlHphibo7dIIwtslMkhRGMLgHW4jBZrwMBBw0Rl5nfwMjRIbUCZGXmx9qOQAYvsZYwBCGoa6AOs5A1Te26d16dcPfghVDRvpQQB82M0vrxq8NetYWAQ119bViGCKYndjQQTIy8yQUlQVBJqbrMA8NJrWQUlM12JqbrMA8POVz0OrtluMZNzGzuNeRYLvW++esMOh0YiqaTV24pJAIsmgqEugccgB/16lqvgeeAFRZeDF9YT6rA8GwpTYg0k1bIls/SGyf1BbHW4yFkkJ/h3oMxhzSbZ7JS439QymMT6pxPE1PqltYtgUzdS0uyFZHo1qlAOxGbTQrOuwmK+29L8kvkBv8EBI5zNCWTGgWf02Hh63MBqPtdH4nsQ+AlncBvwQeeImQPq0+xNHaPH/yqLvUsVtXusK9lZd3aKrACg7n0j1d2vRBWjm1CPIPT+Ag0Ljcur47Qwu++Yk9dpCaSTSW21aXovdJSQGNn1sR2RgH8qiiLIpVyeNvX6SkAk9CTjFSy20R4j9oqfs5kcUuLw6GU7spX12bG/4UxHQhnNkT91/feLLdslXY/aYT/9wjGMBVPx+RwV3AgpRMxH0j5+cZq24Pc+KyrEO8gAvy4UNqWNmoBLAjzkWD6MWzZ/ROOnVVUDPPNTdYLLD6JxewEHDRGXmyCkqCuxJu/pc3iRD752grJOQZxNd5Gidqsrgg71batKKofW6UMdusrDazf/Lg4iyzbcddjqMCdORLvgfQOSueWR/v0mtranRdk6Sxw14LxSGis+SMKUPbHsB5MLK8FiShYjy5aNZH3uBCro2DkpK2H4KY5znGy1jO+d4i9JZWd3A0dHvIN5PO/+XyaCzGBe6n4WdhJPQ4+1kfd4qDjaxgyErzTPnHSW8vVYPn8rkIUkZUpqL6qppOWNO3IISWM92q/yphc2BPw4CnL+cZWylzTCWeOAa64t++/BFVlI6v0wCLRM/R4I9VgZP+ZQ95dY+zg4P2MhvGyiZyiwmQtUQ5KkpeOw/QjdhEqBJnO5Dy9uDLCWmtBha0FaFeYynoMIEAXcGyFNHBUVej1Vk+Jwdby1/AAsOFnmQDbuEmj2DZq8+DG9EUBpNKj+DJ7Jq65avq4IowmmatZgtDWAIXo/Kjgva1UUO2DV4aLQAQmCUpSlKUpSlKUpSlKUpfk62esaAJOkM35j4jB9Gp6pTE4IKN9b9////+djp+XChtSODyH5wmQsiwIkDt0G0rE1X/FAv95yOwQGdf7eHdjp+XChtSviNnrHzrhQjziVfyFPsdPSUVYmpxewEHDPj6W6Zrn8p5xoyNOY87HT8uFDaRIyZL1VocvMei6oEYr4T5OPGCdDxDIUxznOc5znOcuDEUjJZTYUfHZPtluYxarHiVAF4cl0jPp0o4O/NxuNh8QwEKgjNvu8A1/C58MhgOpfxvYL99nEPLSLwyEuNoktSlL8v/lKsiHkpSlWRDgeWhxExGhLXlEB2sdYhnH0NtjuP/l07EmO+KlwPzmZau2IiNQXesb5XsaZYNEovi0JaR35ONOD0pxev58pRGXmxZQ6SRqz+KyllyjQNzBlvJjDHk6VUBKB/3xfbHw4wDRu60fD/Z5tgTWniSt4c7VxzpACjc55B6w2TT05K6cIpjwjf3IcXezFExkXE6UVbJdIP4XxuLtbZaQNcKGsZh+RuPR8yhV5BSzWAg4aIy82QUlQV19KbrBY+KswuuRvOcmUvIU+x0nGV1G2KD04FE6OZYpjYshQMSwlMX3mAIHszhfuWrC36HTLiHz98Wrt7ZAHkL5xo4TqREGlWvh4Vdw3TDnWiNvSVxsAzuh6je4UNqRM5ZaIDDX6te3kNYtUeWbiNI2t0QmTwCv8P2whij6SiMqdtZSLPeudf8jeW/anl2/WVZvUx3wt0NWW9aRZCOXyzp221v3FiG/gicaUIS+FInvmE5bdj/fRWw7sXh8137y8Kz+xigrsTUp9OjYgmRg6A0JlIn7+VO5m0SuUF7jIqKez3bC0v8KRlPzBAGPcKOKqLf9KQBVu1ib7PH++9LB/THXaeYkCqyyx+LutUcwCJ79Vz9kG0y8+G4LypYyEZjzhBxUKMbUr4jMbyzKh7hHW99rhx5vBEcek5iUr+CDYb7orGvtTdZdMvs6iMrBkFJUFdfStyIy82QUWgV2JNygGmNDY131sdq+DAPRMq3cFnVcfzdTXsLVZYY6flv71DZnFQ5gQaxCjyRNexK5uykGEO+yCp7eTZ3mSsAOWEcPOoABOOGEz4xWsXnQwgwjxe0rm4WDgQjaR5Arferpz0yxJk4Qtm2TFZiCjUDdQC2HAEMc0vtxiN+unqvtFj599I9ivPJLB9fQMEMBDWqZm27HiOOtYWMHs97bBoerK/KlqCTUVCuocppDxFPsdJzMKZD2BM0bpm0+YX4lFa2YgLzUn8fcs8A9NBrdx1Y5G3QbPiBnLRj2Aw9RSfH9YF3FpA4MJHv1zrRzeAC9UrV6/jmpiO8K+GJFmCiTpoEra0go2FwcdC94S/7UGqCaH9pTAfzBba3mISMV9d1/RY3AxaN7d3U+vzWH9J/Ng8VxL3j//qq1AneokKofEnV4oIN64Y1QgE63XQR8m1hBkiy+yqYbPAliac2RLrKamDX6IUWGM6HMEbqVxE/va0+qETUS34tky1cDjtHmGuOtPj2lm3wPnIubJZzjfKExdFuaMEsFKzDTCA+27mc7E3uGhMTZtkMuV5lD6pnKQF93vGpagvv40gcT3wXAh47lbpCcQoySjTcX8Rj8n+MuZgNiqQQLREdjGAaD2QP5bywOU3tb7ARkjkNyQlWphi/dDyyC54lzSirgQNzzWC6Nz3V1YReEsVGyM+dIbzq1ly2ju0TtLfDzRHUWhSOtEPDxabX8/kJfAKQlHJr3KQOt7jYTCeUecWnkV0ryDTL94Vw4xMbDEowRRErxKmsac43SBE8XbeitwSN4ER/iEskk+y6XcNSXutptrxEu2v92sRxSTDnfricolmuhA/bRXSq+07tfizDCPficjKznVNlx8/nmm/5CnzBjek/IjyEo9cKj+FIY4rdgoqREdd0RejKL0GN9ryJLS3WIZmW3vUiA6rl+sjDOqf+aNciYJa8eC7f1TNi4uiL+INxMxQe8oWHE9OfBi1vkZotz7HScaS4ORQHrNb7L1+CeIQzdV5gHim3VyyonbQ22wyRZYfkmcPPrzX3tN/zAG+cvcL8tvbj6teZDsi6dCny39p0tk3j/yhnt///87HT8WznkZRjY7SBkHo7tYKz5RX7LAj15KCXngoMz1EKJJHnuuOfqE6hlSWbRD68g0yqaUCuHuaouAFGVaW+WJvuXZzgWBLLajG7e8YHAUkiUNDrYd04YqbnJkV+Q5GPiAsx6mQbUaUydl2he/S85t2/ao8In6MroHEbRSbSejndDC41lK47H6iO6RBboOn6lAn9bzrxxD/qq3NW4+bc5gxY0zlxqpQjV6JIxrZB3VdQVOyXUq4QEh9HsmKqLECovV4+cVhyLp7ZjJQiSkX3yhBHUFeKtu6E7LPo0vtW5pmX5EKcichs+WU7hNzkUBN9/2ECIQUlQVA+6hojLzZBSVBXYmd5eEiFgO2BM5msB/J1uvrIY5UUCuxNTi9sCeohrntr+77BxMjLzZBSdSv5sglGCNmw+SFEc+hSSXh8oxxDsExNk1/gdEAEeon4BHNJux8apUaKtEEZIRp5ZRPizxSxEG1emYVs+JrAL46dmGvZXVcPOxTEtR7ScQtZm6QqVGMcYv4UYSGlYs/kW5Bve+MT3Owp6n9Qf+X2EpfhHpvkvVf+W+WlWBetnoFH/aJYe4K6jrk5xMGgkcHEMLyjaTpNBGlN1mAekurdXA9FWqId+3GfxZ1BXaMBJ28648UYbfRk5cLWgrn6lAQ+D6eynKYFoOKtK5wdIDLyf40izLuukszRC0i+83z0bVgrLcERE6dgaqgQz2Q1aCf0Oi3KINXdqWe+afBq9sDixdq7LoIYaF4HZQsXOZdPacdhI6jOLT/kJpNOn1Zf9LX8U8bDS5RlDzMaQ/QtBSa6NtnbJCPDx15SCpOtCqs3ynxAS40iw1ts+pcaUILmKeppoGCyWbxKIpNRz6Ao44g8P4JAOXChqqVb9Cmw3GMMmTHr3MRmGM/6SzN70kGYV3qt0htJ0p8pM+7ow4NurLEP4sb0uT/0x6INk0FLLbGxjMF3RY9jqDs/qYhqWNlojxRioGoqw6QGls1wobUtF59jp+jxBcA2Mb9XGt6vjtP+Qp9jqEzrjxFPuWgF4g4sisj/kKg4hSlKUpIi0BonayLKeMYKMAiWqMJT29AA/v21cGycCOlLaXPDH0Fm/PKpx91AQqTugNjeYpUC+4AFEa9d8T435wN6YLpbS8vFL4vuuyMsv2mnvF/cOKVzo/3pvlpbmQbYBu1QdaR9L4/XR0zZ8XvZAJYF2Xvhj9yt7z4HPw+oWiKUL0Q+xY/57LIo+zlulp/h+MidRIxJlIHOTbu7vGmau59/MAkC8sFX+Rcf/7aZ4YU3qcTCHzQv/3kQCAOxb7T23aUIROVVzy5HxnrnmH4lInIbojrx2t3J+iX8a6VxHgRgLmBW42b0W3QiSvMJnA+m0YM0gWHoUhiENwXwEb0fuVcQjemY9sU2dBCI8vZ5GTl3c6xGiu8SGD1IR4FPh8Ak5AlxOCdwetud6NKuLbtbtw3iZu+5g0LFTKcu2J8n3TdCxegLtR78J7/bA12NEvKmcredMBn/Xpfl/X4TCBkJlOK3HIN/5jfrHgKR0bPi1fnd9oE+ffJqLkfR7GoMWZjpEViR9OUlPvGduVAqIBIEXuspEpshsNBLcFZZ2Dj01QHrOQ6TTqHO5IXUkj524AdGJJ2PAkv3m+k3zCEbG8fprvrytTVvoXRBkZTiWG4VWy62XcN3mVUCbwI7rDVfhDdBvJN+nFXTJhvGz+OFpnK8o2Z1z//e29PxrSJybj7vOIYFhhBNuJTGa4B8pz2NWtapq9cOVFk4F/XZTapAP9PebOtLaP/zn8G7pvTkvu3SdEjayQw0V+j7tKObT0DzhWyrYhyGvwAtGnxQTFNZMLP4xUTvIFW3jfNSFPw/3W/K/FDr5M6m5g63IJUTMqBfcZQtay9ktcT/P47qZy9W/EgQOaSL0qO2PjWblOgep/DiAtVlV22Tvh3gta4qBNe33qVYLB26mrMiegH1qVzorQ4Byn8w83e73fxnx2wjCsNyssRo0EzecSkvgxUex3DRtzKYvO7D9O1o/Ea+8UPjhvY/ddHb0+JL+Hm4Rdr4IooDYDgCHSEdC7R8uWK26SVLkxPTKknGk9rLNe4HVcsn7W4pk+tMx1aZrwv93PbXKBOquBiHNiGf3p9zpD5/HAGxCCGLL8W8ZqPab5T6o3hY7kXXDMKw+brXEAoVjgpMLLWW2THGTzfnADBH6K3rF9oG/JviiLkBk1GuXW2pFalUga0QBG0SafOi3/KHA15KRV1JBz7R238OXhzha8SXLg0qNV5g1k8+B/zIhRPXIbH2cmb5KSBH/QeiIiMf3Et7vYlcgc//hpIqEHYA+jEOxJQNR8F+E/jIOfDbxv67KEoftpfUgNEd9PnlRXaNdg0Yef3BWGXi9XJxKX5bghtCo/tIjxnEe3XxtDFgqnxquQdqv+Oi3jpClTq/yl85GP2FTZuBabQoyB8OQEfjFreU7kOhV6M5RaSV3zJybhw+3yDMmesH6i+K2F6PMaj4EE0t28/3oMrgXr34ug16lW7AeC6N5YAAejmCAADUaqkJQyQvI9yAHQIAAgl+GAw2UUz0RqwMsh7+YSOOjTObXOsz8cM7fu5zJWSQ1eivWyCFBD8nJ8LiMDDlu1sLDN9DZdrvEm0K3MTqGdq+6Tn+xSYPc4TTZN4avl89m1WXo8e6IZLZ/lLj/zr5oVlg8inVg/9DMpG/yduptRxfLAAEOsoe4TtuODAOWBvz4A6dJie9a0m/d4/K+gZaB52MEobhcbRSlgwSMk6CE/i0xGS4qu7sPYROn7sJmJVeXJwOi1pWx7z+/jwPUPd1xCYnwKHiQVXrfx+ra7yjs4LVgYurN6k+pXIle5bdT0QY5B/jmbzN33T2np71ifByJx/N9AYGBi0SUpx9dad5kGEP+yyCQj+sOtQeql9FeUT6MALMdEWDtFs043QIx6s2tKOfEhFcUrScKTHpQBQXRpGhigXlnMeU3f3jcug3nWa4H66QDp1AS2DaFFXXtgMlxd1HgwLUGws047+BvDfvfAWXfkjthWSiPs43/Y1Ee2YQFBo9wVFNyen2DvuIMQEWFJVwiP5ZqzWX8lDdRgvyOwcAfaH+Z0UhGRdYMpwipxjBAxSsk4RJJao0re2Uiskz/0W1YVhIxwPCv5F7/JTdXEum9YkLFuyue4UbRUt1eQJdhEnBsKMv3NTt2yLQc39sIPPQR9qNC2zBFFRvNG6aNQKevwiH1rEQXqgEkhcQdFxZc6HjmuLX/e67z9Vpm+b0ua0HXvhxBWjZ8RgqUIUDVU94cYj9Srsq/rcB0e6f5ZerryS4/Nzex63vvkUHO9EvN0lfJibIxXnAdxME01fgr3VhUOKqzwK+VYW1QcYvJg8guilhzWsHSz4axB8VodSE4sg4QDrRkQuGyioeewVaOOhef2OM2aQ5lPFp4aCrx/p8o8vNdE9ARAd+Xg9GffyIT/3PhU5D9W5kBiMfw2rOaBBpkNx1LaXpHLnUQ49djCdu3ezeB993gF7NVBjD1JLYglkEwFc1POstzH5bjMkA+TZxT1CzM08oFprQWyEHNCt8wmzDdXFeZgr7lZ8a91oW1OFUS2mdXx8ikBOPretWMRkaCSmzkIM4m3zHpdJdms5yWsZFdW0qSBRkjP4Ok0crBuEKaroay3UKoK9JNHjqCUhFN7ZRvIwuY2w/0jirNYOySU+pZI6+sZOq2IKayKjTATz8eAwI4kJYbsDVC9QfGz5VRY+6DLd2nc2e1HnAIW4EJkhHchl7Vk38yT0ShMnptdX4cEy3O67biM2yFDuF3rYsT9FmbcsBpKWXVnnxWX4uF4h9sO1oyDR5Ea/K0g1Oe6k9j0oPAp26rsa7u/KpGA/645Y2XsC6kornb5wmo8rphoeaQTUm3KW/eICZjglLmtsW9ro65NhGjG0ifuQhDhQFa6FvevHqyImhOErZEHebfzSjBiTOVA089Eq+wQhsGOmg6tZHlNUzoVZkdlcef5Ao1NJLXl088Zg6ApXRYZ1BKFuKWU9br4GdctE8Jt2aYJ98LzxreOADKkabxX3ncfgQ9kT2WOFl2QjwoAVcmpugW03Fsp4xhLFAPA/D1U+BBolVa4FtrcidxTFBnSGskHMgmF5Rjj/BNYlQzY9p9oQ701BC+TsJR2Kklt5PdsvhG41e1kK6kHg2qP7BKqXX3Ay+pfGR6qJ1P4p8BfkK+ZOZ1sTE2ec7HxL4TzlZCon62An+h3tTYnVAURkvWMkpSwxBPmQdTj41ducWjAE2kRhloUFow0ibxTXdy8wm7YJyKXPDt2QKbi7fa1fg/12B9Bj0I1an2XCUn1wWDIkQ6rjbFDLzwbEYLGP02ixP26+UOMAMm9KAze2gwfTWspw6JwexIvZ8WtbTg0B3bk62FQFbL/JXFtKrxqGztdY54POG6CN0+0Zos510xWP+tWeLerGv6lwWxHN8g22vRLfMIXpsd3I86nePhMzSkpv8ZCZ/SSYKqzjAoMteybiVUiCSHe2Ifb/vHJFEs+mays/wRI5bZDSzfQstCradizdzCu3higjIqAgZ0u0vaYQipPCAfzq5gIdq1u7MuaeZwURxMOjDfPD1kdB4rAz8uc+XC+DrlvsER276KVxuRKE0z65mbKwyXFvwXkOa2XMQ1p9nVys5MLIxxVj8IhtitBT42U9McyLw5U0WFv4Y2+cVFHl6pkUjNRliiskmfvHeFtK3d5e9JJ8LZibaVS0HF/jyYl4WuESZPcZPS9I8422BCx0BJFGEx+MXEgtKNZF9i6xZMJP4puzX3X8mYR2zx10yGfuwN+7DOgfTt5hmFKEDJxD208SUx2mlPmglPMh+zMbkQsyN6YJU8cYTd4c5P7ziLqHwtMRxeOk2sfwgYXwETyQS+eok/t1z2y6FEAdft3oW1yEwTTia9GjsMldo179Vz9lTz5zPf/vSBqaZ+vaLLqVZj8I9IUCZh3R3aoZitmRUrP1QecGAoGHExDQZzXLRAMy8azfp5HYH1Phm0EHKwZvWuk1R7YqranisSEJcJ0FdEcqX11ny+HixBKfotfrRqEHUbrzyMW1ZrBYGTO2FUgMw8scEDWrIlp41P8ureQomzYoPNRiw7vxTJadCxE/njDoz3xtA1ENDjw9xj4uLuti3UpwP4aQnZeRnqmxo/gXvwnndsDjVTUHSoQbJpoKKRw0qT0Y7/2b5SP7blrzG3Zh9s0ZmbQjwmboer3j3Yct07ZvPf6p+OcKgcFVLlyqGOdGuJUWGq1WFwvshDgAUO3Q1/X1j4GjfGa2J/kCIXYWeAZ2ACgxw9vDex3rSksrijheo05F9fVQcObatAP3UuYv3cri2Q46ltEHWsW4nKQCHKqkJqxD1khuSyVltM0KhZf+01XUXsLBlA3QbTmrtx/w92MCzkXvChJh/NUWw1vKUy8Z+6gVn00sQN24q4hxQnljO9kGwiVR73bh4GBaDG9bdTuIyZyPe/wpyAXQW473UTXN+20oG3yFLCzyotjLLBVqkLBwYusr+I6WemGSrl5UFkuWl7CtOBKm7XxMVdkGg7e+nohbuWCVkf0cAXrbe8kuirtgbOHaVcuztQb7MTURhBfmslQd6HARaY20+T9rPw9SeZMEpD55MihQeX+t5syCb/B+3a9pwTb7rjmmBzaYtGXQ3YyTriGHgfHJLoBzUsOsFJ7XIVaPvAABSVkEFKjLH/dw2hhU3V+cb1N11DA6cGO/Byq2sD1pBGwWhBFzTeOGxpmHIR5FnQS0L0/pXdY0Kpb4J5tl5TzhdLnKTa3MfABA81Toi8C16G4a+w2SVxaig3KQlKJfy2CsadhZlrgqn3CmI+jWkEV5v7Bp2zpMM1IERH32Ax2hRG8s1RLvR/jVfWQsRGDEE8bJtnnZzeZMSXBa/7SjvScq59YHH8MOT2d0bGO2uYNh6AGhWAqhbaDcBU1lUSDzRHzQHBz5VZJXnpUXNgdO8rR6rjxvorWRXlwbEhhjidVOSU668t7+VsmPKPi0t+/ijnUrIMscORzyYyojyhc+F7uub06cMRG6CLUpvPWix2AO1+cv8OJjvAI17HfTB4wfkt3PadaR7RaAwWZsatOVNGONAChq8tR3qmWyplqRhbN6vS8y5DkyjEQ8cPNFqxRu9V3Mz6t8WspX28m6zMd8nVgXeK5RB8/Aer0SSF6JNrUNqzEJFj9TvsQ95hlA7QzTMU/6FiCmsHU7cIedOgtd10flc+V5f0zhRPHt0UwUgIvZfh4PAor1kFEeNmAdJ7NxRb4w+XmZEozkEwCyJpP3ducJ/ql+aGyz1lgVa/eNShVJZhmjGDUrndK/mZJliaDXkPISDVnb5GCc1v8hs2oZCbtNCqt4buMLtsdgc1YbBVsW4T3D/WUcni6K0kcUl6fqWV9o6q3btQJr1L8dn0l2YjUERdXE+1+FcW9/vAneOf3eR5r/GB8N0KggYpFwLG3Ws3nnvV/bAIrSbck13JjYrrfkjDG4iYOXCQI+EUrfWT2da02s53RSl9uLNsGd99zdCoeChPhoxcPT8+QQ5QWUx5tpzmm64lObrugA/oFuX+YsOp59Uc1VWs8ANO2dOsr2tJGSvzDqOdFS+vs1/u+jdcoisTl2+6BqBiuu1Hnf64R+3HrpuXxPc2YpRsMPXoKjcvHJGKrDXVi6sF/zcRlU5rzLspbm1Y/MRkVWEAumtLYSLIQH3JQW+BvbOSbAIEG8PSYkhXoWHJzobcu2UTIjRvVOfP/M0jCU3OcUEHInMRGFwkmKrexTpR/28OUTJqII5JuCORDbRnNfC80s0bEgMg/nzgKCQi54J/dj2ovzNAKxRs/W6MesZ/r1k2I1/zEchWY+KnetkgxJ9aHRd45Zpsneb+ilJrLfDHTEHxyZnJ1YuOAeTrVPzXwwfRwqy4qhyjPUrp4NtMeL4Lj+CoAoiu788zRVR6pY/4ZMZdKdUe6Pp2zb3fqaAanYDDqQPPkOSDoTBu98cDasT9+bofAybnUJTBcgfp7M/g42ZUrsd5i7PtdJ2btwwgyQA5TUeSZP7Nz4OHiqBExPwDU18OD/uNCyi6nNbb2NxPLCHDQv8ilO1qMYt5A39p2WCydVAAE/IjUv8EkmRiE/SrR7Edr7+URE+XHOltk3i6cbclk6Jnfjlq91xFJGfPIC7L1HLXa2FXmHaiGSxIkW32xDIkU6drDTXx4qp7LKA5u4KpEzkFKpmBM8Kc/wq3q+eTZsz/VWf4cgWBxTBzfa59dZ0eAMMDxmrUs6Rx5FPqV+zMVX3AXvSX9cS4jayZmkxHB/vKD60Uqp8p/pvcquPmGg9zctyKVDBxchgSRhoATYaIdAF4bolwWaCZG09Xf7fIjNYGxWHiu28Su8P5HdLDNwaKKi+pYJQTcNi3fYJz1HYAFdsFEE6nCn6d8mKFvAK5ia+UBWmh6KiuUTWEkeWc+y3JEYzNLamyd9w9ZROEM+5VBr3AeTQqgkUijg0xx1NiaVpOK+oyZDiEHbIawR56Dfds6exweHbWNJDKQ0LCoG68pp9oYqQ4aF/kUp2vj3KxziJJ6mxu6mtVW6SmkKeUmst+m1X1GTGQPC/ccDLqpD+lcgkyj6Er645ohvcAjQMxywULDDnUs8iroLtxu07LBbbOLlhA51mEiNTm+ZUEMxtoSyIfVLH5McRZN1/8LfGnV6gK6SD3DmNmwSIDJSQQFHQxkktKTEkN7mmgpPrQQ1UVtAPV+LImUjz7cM2NN20pgtVzdxTYOvLV6izPvzMCcb3M+Z9Hlfi1imlnLqLUj6qCT39h/u2ebA2lTmgu+VQBY1Q2ccgFHX15e1/Ov8GEzP843WUs1zfSGD0Qo8X3SsrqTWYAAAAA2HZ0gmvHU652p3/mW8ViI/8PQRTXyJD2/UfyJ9e67OyaNMq45Vtfeg0KoWG1+x4V7YnVLPiwy4T3+nX8SMCEmSpdpEYUp5gjSGrTj5t6Qi96uukJC+Zf/wYKFDX6OtEC22zpc4HjF4O67FzkSIDWw0/W+y2NyRk7ew42mEyRNhcDdQ/d27msiwqEkW+1XodP7C90YOvlI95h8IstAfgL+SGlhTscup5aOQUwMRRTTxvhJ6R5lwyvUN6wjaXyMdP4RUZWfzD4FwakIP1CwIA+CTmefPNFefuh1MuiMUf8+FWbnoCGcenRZMPw3lKCc5D9RjK115qbtI3vceFSTNnGpkWM6UHeLqMPhw1MCjplOFjwe6h3Hj6//kzSFvg8GPiVK2hiHUQxNi8RyvGIz5bG5c6TaPxeGmVa7jQSA0TYQ74DmU6HdCFRTKpoemig970klGP4QSmpd3XAVEQJNsBUA8Xd+0TKJV503Kz9kQPGuA+8zNPlm215KaAPCF/kfCBHOkQaRn+4YRrlHPcX+yX9kEx+NJVXAY/LUWY3O+odRLHsLnJ9K7jT4pdEs3iriQn4P7nhVG67WwHhOiGF/Uw8lJj2UylBw8KTiwqJD6KoKLV5tE1u10r3Xmv3/5Zf2U6eIR4Ef6j+XmoED4G1YOeTEcSOVcnD5dFuF+dBA671gTYfv8ttjwmeVcu3QjG+yZW99c0MLo0ftTtZNL2y7ef8Qno4m4Cn2fsSn0Nu7yQA5wz6lPBetlEAkbCd3S0JOb4R1wU1PbTymqMCgmRASVfU22p6UZeBH5m403AfgcMA0/Nyr2oHo/TIP1BU+X1eay5mN867vy4NThQ2QscqWms9J7T9APc8zCjAmubzOMBGSeUE7d6/hfww4gPPEj25UHZYXfQ0gp0bKtTFZ4IsHc1qq9A20eUNz0SX2sgM8rjKVG18uP6fWkv+Jasaxsx5v9OQvZWjE2DqUIi+5+6BA298e6cyfRXTPUSEODs31hU3wUAjGeyTDW5pHzNjVZK3lH7cy/meM84mULFu/zn1+plEW58rU0G3ks6gTR9fxePpv3L5X0P6Wym+6apGvcNZkoCHLX6iDiI1l1W152LgcgImgRqppKV2mV+xxSR4Itj/xZ0kCxCA+U7noEVl3Om/X0SGSH42npLvZz5Sr3kJJgEwxOnGEh3u1AoM8hijbXHRmEF21ARJmxoQJrY1dVd8o2R78TMmu1NkXDH1RSWnPxd/Bi2vZuWnhyGzZhC82B7tZuFJrbb3kryiZ+yClSZ0/dqL14bAHFUlRIz7Y7+6sbJ+S7xZRnFAz7kJZecsBNfgqSOcplhpgg/EFDaAi/SbtJt6w4Tv40G0VTLziAcMCs/oLXrxBWZqXyRCDN6DymCAue/ESP7VzqoJ7JMF+K5rgZPv8qh4Qk9mVv0O9vIc+/LvjR969aEG7b9v97oo9PhoL5RaaC6ArtPtDoEn2w6jAd2W15MnZGaPOW6UJTffAfyGBfKubcNqgbYfrYw87XeJ77/HLHtzIMfLXbyjv1k+ZASUV7lCGhs48rcFf1H3a8QeMgZyEgRhHDdRL55NZsWeajH/qz9P2qZ4EIjjsE0wv2+EVnDd4XGZOj13gMv2GYFU6d25iObCfbfOtTIV/KW87z/tMvl3QbLCACV6CwqgVpQKoRN8mxzUAd+xjFtqlmwkVHMJ4WxVdbKm9cduE5h9rmVbhCO2+z6yuHvmDVPEiYTTriUBlshiXh3ayQrPK9F3YBzreQMEw4MIX44tR4c613cwwMaLI2deAnbtMu0jJ/oPt0lJi/pduXRt6OsU+4aUWWEkW+pqC5MQnLV6kpXc0KFqYsABOFDhvlkORYCPdw9nbJg9wfcdD+Rpob/RXf1OKisBpso9pHmUE6Ll0abcj5hBVTwjxe5P8imp1Ss/a8dKD3KhFqfSGF6SzJfS0fvb/dF6vPaE2xcrE4tU6TOdrSRSuNuWWf2n+EwxWRPry0c24qZDc3uiUGW09Pf9g039WRATqbQIAFY767TZeubd/D3EdYiyQZWblhTn6sokCLQqyT3Tgty+b8SlrpxWS1zG1I6YZosZi3VuoZlcFAPEsLiWXoiDkJrpiSconv+bmDaCUZsBcXJcQqzG+DmdlXRLfQY8bIx0aRW0uUigIVB2b/7d6C3NnuFyr2lO3HpI5gLmKJ2kJtvRqk9DySIqTI+ScYqXsgDbIlZEvTfjeVpi7mn2purBO8toCEsoUkYD/pzmVw0SAXc5hlukl0xwpakrr3jqJ5nIgYtLA8SArs9uYJQjJzdIaFQd/P9wwaScnYbgaUOJW9o72dF4r2b2dGHV7c1mnTkuOr4aShO5WGoMPx6bwotUZatC2vwiwEP3ImrUh1/NRHTKQYxow0DMnLHd6noVZwOi/0+q7Gdfelo4bd60icuI7ptSrHzXX43ntj1S1KM8uvleFIxyyS7Lx7PXwEVTJs7WP+8/hNUX3650JDYJhUg1JDjETLwhsf4QJrF8aQB74fwYm60zYpwnq9oilGgDZ6Np6SbahzlVLghXUfJUmLCeAx9qnDh642399ODj7/UYeS6oie9ex2O3Mnel3SGNfE8SKfWqtl1rlLKPYNQMAfSLP9O6b04i5rsrSCzMlw1RdiC+eCe8Pb0rcYJ9ktbNy6Ibfnhev6WvXvSD/jTRy+3hgAn4pu7YN1kyEgEvdfVtRihtOhyd1Y//mtu286Eh9zq35PbFiUYiQlVVnR9kAEXNt4YJalekvixFiXTNYv3FB72bvf5k790iscH/r83kajPN2m+8YlXobwKwO6U301UvCzFCaFIkAbshyJGD2VL9TYL/6fJ/WPyKe9VClnx4U4+M2USkyDpfLEn2S7ZNAd+nQdYyimUniVIJMAxPwjUR3gUCZMpsRU8yJbCV9+9FTXtjJ/io3P4fGu7xTELDwqMVmWRdC1igtA38YvDt9ySUk0emskl7sVxysEMwAbRot9zmnR9tFF0uzeIoDt/JeYFRGQQsQAUfH8tAPlVMhzXZ9xOzkfZduBfeYcYRwzw5af4OdQ6jq/vSKaDWB/6cEv0mbZGxWIQ1IPur+PvRjWncsAH+O7AfsH5WAh2gC6m8F8b/c1E2mubwCvYEaN7jrlWDIFAnEdPMbg49UDJZjqtrZsSqrPxnD5bh8g+a64feNRWAdPO/yK3ybxB5Y9k22wE5keUhePWajBTjDGrbQgd6CTjsT+7XRhUkf9TvRAZceDOm9GOZy1wF0bnUmOthDBvH/xuUk95jnwTTrEnWf7o8u3y3lmnTloKa9L5TC4+5dV6NWxn8mvuoCz8seyGWSf4Ac9Ll70gjOgx0QA9gMjHJl2KZMZ55tljpsVCVaM8T2HTS0xKG6kMDsttx7I4TQecD2uT/32baMrzqXcOkmCoidmSAJcrZFy4a2ioTwg+v3dn3CveQ5oUVG51+7cC+jzJs5ihmXMDO4oGNqKcoDGcU+laUu2ZrzEMEHHqrSxnr+MeI7mK+IfLbuXIdgCrF8JL9Xkcd1sa/HnO9ruDBglecUF9QR6rTAzYavUgjeGFc2h5auvLPmxW/zVdiVaWP5T3Kf3YC8+RhNh0uE3QXGou1RvWszC4wPd5wBU7AbsiYAlxa5sokV5s3bB0EezDVu3feOgNfA09B6dxtlJAcj+bADlB+HgkuhoRxizdwiCgc1lT31qAvTK46JUg2avYPBGNOMYNp/06ASOA0oZvqwjmyUolAPBG56LDsGybc5bSq8U+1F6LSiDp/ESiYwCUkEjG6BR+sGiD5ZRqZOJqfGgEJbxaCCZWCqqzIIYidlWL7LworI/g0/yEDj3444gUn2VuQ5Fe2O7LkVcIBDBUt3XFq+A11OsSEPfMgMyTLTSbXciKiTBv7utKR3w1Z/kfWO8DzyJpNmRBJi53K8jZbyavZANpTGTqMdyg7qg7gEQO0u6lUpLLDT8Hx8AXxcOY1sNZNq9ElA+GQkAZ94FSPOyB3mlCeMZB1yrl7efAmh70SkeuNROdsljvuOqFiophPUXK+nUdQYbn3TiF85Ok9Oaf0YRTDSmv5nEKbpO7vvV2IJCjjg32qnUpQl05rJZ+8gBzjImY9Sma6wow44O1F9OsKtDv9T2Oem5wdlgxAbfaBI+J6DVpp3BQI6Fc2mpOsrI7L365pTiX1MuQrhmL6cB4kru+YvqgBYpwgpD9M9chw7Q1ntLMAbgrYs/094iKFvWFCOwjeDDTseK0B3a40SqCWRtwMC0c8b4tPFKbicscz1LD2IqglbavETlOljuAaIr2dQ31ba/jzHPUEZWTSNOEt7rOqZBygg3wdfYuBltXw4pv2TXB8w3ViOIDmFxkr8TIzQ1b3ch/lRYfnX7SgYJTV2hmnh+adfNv3Qn/C6jCCSf4RsBHJGKLJNclr8eihWbyoBsz0Y0R5sefqfGmO6H41WNBA5hgnXNAXsWetoKwcFqxD1dQ+6oO5JwiWjTVNiSvAAKhIjugMaQ98FR1/nFYnXIS4271iF73MNnTFhqwXxnO4pAuYZZxl6zYKPYcFXoxClKLPabvzl8TuJkegUy8jXvETwJ6UyHwUpTVc5op3enalYfpi4PO0O0kW3qP3cqW4+I0c9/TCwypgDHXm3FMA4cmRRtG6+7wXDxDkOHw+5f4aduW+qskO74rJP/qgexvvNjVkprxs/2QB7fFX7y2dlMiUD/xKWOm+kK1k0AZWaedI9gzS0UFyyHKufVmhxHHyfEhwveSG4CT5duj2mH+FIv9oLAZlFgMqt5hba/MvEli2v3BNjjy3a+VU7MAmscINBeeeL2ZkSPPltqzvs5pwBt61dLjXO0mnxTQPmXMgcx+TFyBKqk2ZBdyf000tvAM1ujcovQF/jZXXVtzEJutPYDrcs7A1JCnLT3zv6iV6Zn4c7SE/3IAmmA/diOEd6yoj7u2yxPuE4hXftuoqlmPvICepMFH11G3+eqi1pOS/EzzvPi2GRlv6kvsBULactL/EJBROU3+BuytfDXXPEfKGKz9jlXQ0U83PaFGtXfGparvM5XEdpFskgiVp1Ujbn6Va7wpRSC0ceXjHpD1dn41LukrcFl+I4STpLYrKtchd7jLdl/pYQCJVZg4VrMTKjvMGRxDzaT0bmJaDZ+gd5a9aqk1EWJo4flv10MBnBCeg6z2dPluRkoLXNO8hneCThDUMaxcGOvDI6MPRgYbmdj7FXyTXVUNo5pIU5gd+gAUTMfyXhtRr+k7kOH/UzhZ0yCPxM9mOmfLVrrnTG6IQ0EomgTAlsqAKkWGPj/pOLlKOfxlxiF6Uq6S9+D3XkJfTpfUXBn9O5ItPcfZEpEb7Z5g8THWo8taeqQZImQSc4r9ZJJdUF0CPhwuw5NwKYKhsateFXxGV3WE3U59CSuQ92Kb9vF89dzxxyza8Ye/xE7DoZFkcIXpI3MLRf2Gggh5sqvrRt6LH/9Jn3Xr2XfRtXJN6FhaNmRNAZYRlS6UlQg9A3oiC6Mf9WkzKURfW2yonpKbZGtxsvm2BB/QAKTsfRWxHpE0yqwa7W04yUeZLBMpcWLHZPWQSWuFf233WUbh1O1eINolkX3in1iMWwsnesCqehFLnPdZ/sz8fThOxu/8Rwz4CwQA/grg7qhNpKzfezDiFUoMMwEBuM+Yj5Lg0mVfVWujPMOYpgEzGZdPa4ID1qCbzUyEifJ1Ni9N+tH8ay3H4iuwuIjWVScLfBJAEFpBh2d/Omdfs0YDI1a3v4rf+GtuwbObT3rDQ22LTRUfltodTNDN1soQldduM92jWPVpqNdFL7lfh+M3hAA+xAumYTtm94TU9p9W9cfiEO4VV3lkNJeW3sH1LlN1dv8UiIc/zbiiS384LpE9wtf60UHxq9vJRIf1ODi7lCluun6mrUNJupgwUqQXLmAHqS/wb4tNc16oiWXXFhERy4oOK9jDwI+HCPqJ6EvmRLEhKFud8HniqGe87PsImXM594Wi39+rVh/h36i2SodEnf3stwBHtjMwIch4GMudShscgkSAXkxvjin3nZ9hEt75x+8dnbrpPYvqjZxkFm6inDeL9YxnGN7wXWh7HA5yAS3csR6su6HcGFGU7JitzoweLV9jRlQWs1/lnXOtJk6Oa9dFjCP8eicmF4faT0jJTwcTOL7sf2tK2465lEwOp+Hr7/59y1oMHuvR8tnUXN08fGOYHZCeDn8aFPrmLU9VI+TiU20tgfC7TNaf98sC2CItKJ5KfU6ehhmjopxs16Xs5nVjStugN7bCyBJZQE/G+iBH9hqQze+ih9eZtOk+qNobT3Lm8W+cSbH/SZDPoEvCWYv2XzIKwAZVEBQO281EA7OU2u9yKeJMsG9gIL70OOVzwt+tpjYyJ0UnHX5JYhSKubacU6F18KeL+S6M1iSD5AB5HECaDR/ucIHvoA1uJwOnyA0JeFsm62MZiDoHyhk0qLKu6ZdwIe5xQBSJK1nykSE4UT8ibm7t138Bs5alqg7jXcMI2ofpknQPDkSu5rJv6EhYEldpVq77cuo7Us2c2rE8cAUdoFpzIyQGBrju6PtetdgsB9Nkko8pVp4sdFJahh+Dkfixyhg4cnH1lh1/nMeJmdPlqbKa2icE6VXl/1CcjJgvDXlIqWipCvOAMG26SbrAghWlev7cRQAlnmNvPPrsyzgGDllG0OKH36y+BGzky/UETZ9G9IFshIP2zzHgMmuHD/fj6L5by8QZ1B5307Tu8wqhu1aoJwrk4h2LIN/I7gryUnw2zz1rYRmGKuLHn244Z3lrLaDs1n75e1lhq0jd+MOgPGgduDKqOOMWiBES2SRqrygx4M5xeMRWgtHVzXHXw6XzCHqYZfdHPx670LaPRy+73Q/xUkycCc0mAoTPAKtzjVJwaebpsjaHYcc8qvarExr1UO6vujCc4cobU9vgAIVWYQrTiPTcQXQXAH1A5sV6UofcMhInjXvjV80hvF+VUaRopfnIeTsrgDzlAEugHJzRcAfs5zuwAevqu/UvyL8hAezfdhCFgfp8AuktjwAuj0GdZuNp4A+bdP7hZaxyXjgUW6DYxTbB02AQP4npTSleDyOKVKk2NYNblQcGywGp/x93cCXVWRAZlnZ3ybdQ2S3WwrJeBnWb5+zkC2GRa9538pld576iuSKmFNe2LKfbWh+Kl+KP/qeeEFGv41FmGco3GWjE5o1u6BYZUOjvZg3zAtNJ23awrZF51IdikELTdV1Ot4srfKW3YZ8HPvg+LX2aX128TuML0frQxT2cOWhFc14fUnJWIPdUezN2RTEnl3vP8Ox7SK0tCbXK6pPIMImMtSvkDcUNNnkdn2frM7YHrf6q5HYVeIryZLe+XNQiczRyUmnmPwoGu4SJgEj+8BxMhTrNgYTjQWhwcj4ZejszoDzPCEL/AsbuObrO7Z2UXGp1Xt3eXbM85q7e6AiBRCYj88OpAdD2ILaZL/396PXZ91tF+UBewWc8F/+GkpqpDjw8QJD8jg5fWye/88ziCetL3LrROCNTRCdbWLXuuACJ3NqVeaj66eJOCMimk67wnfvDg+YxkzIsW8KtqgxgzYfktzqCcAsjzlBDPC/aibjQawAZRV6bOsIkoG00npJb+dZWk/e29HONAazVtwzZj3T3WXUswMjD5IN20fvRZmwNgvaEoZxxcoycsqSgUXkb1tDDNsI7GCCgL/ag4IYeTk5Xw4jFgyqqR8AuuDUOJBC3eGGD1uupLJ735Y3uAHgKsWwEYHpdvT/dnM9S3/GSFYbaV0Dx4W/UqYgkOwouKOSKlhidao9Y6e/I11OxP0oj3P/d6i26ek654zrFXCKEH4ezyaF1ZYfhuaV6VhnLUobe7ANI4qwczmW//hnHMNF9l2atuYnxqaber3FeLc2e46PyYMw2H5GPjkECVw6x0PVsci+9xg1a6ONQnsMERI3J3CEhxZaHtNajt6N2phXSd5h68WM1S8jv4Ezi8YnqY4bURRbZ2bOtPmnbHR/1ZLDsToao8IM2a7Ami2qEiSr/qJwu8tiEnPT/uI2ncFleDw63/e4k7Y0s3uwwqAffoPzip1TJtOxDr3U4cvN63HMXX8YPam9ygXnrUESC6P62PCpIaCzXafiBQHa8WgjRpnQTZx0jkEHydxijtd+NJw1WYPkKEX7uDgxmcWL/ViACE0uB1TQwbUbK1IpSdKCy348gHbkTFYTWX2FtpjmYxUK7Kp+MVl9SLhEm3Z7RKC68gm3HskSInv7wbOBsoIKoGPRHNQxymzRq5e9b1oJ0R1nMlK+bZx3nLaKJOv3qsIlgwMTV7H2fBIb6cVY422FPQLig8I9U3n6MaNhMrqOi0Rs1A6kH+uCZOkqhNEYylnhMfbvFZbgQ+DLNIoqkiEbr9igVhsxJ/Z7rfqiTXxmYD+huPYfxxWoQQlb1eCe0sL68BSjFUfAUWzB4+DaSWn0gLtI2HT2NbctykvaH09XczXhuFs1aH+uWmcoyOuSDXR2ocDQsHoAPnMfyW3MX3rxcfDQwY9fsCgrjDfnh8ulTRQFkvY6tsI0MVbbxoiUxkZSB5xVWj6+d/HjdKtFoN09bdXf0MPmmYffL1a7OXmP/ky7IlsleYWTn8LOzEbwAhidEslnCdzmwcqSCh+GvXZCdcBKYqE0lVGbNneM5P8sJWrtrUQM6OC3emLDDtXuKzicaFAaG5idTdrPnZMWVic9a9Acmm8Q+OR2Ku8DbxCd9hfYlvm4PkV8rAh76H0ROjNMSLxFE3pSNvmbgKv7Z+a1qJscI6V/hBmMh5x18ozieMxChDMjW0csraGQoNlm639YNLYl3Dn0KJu7aCI9d6la5lv/VwV9+acxnspo94L2T6xyCDyMzzSCvwbKbagV+v3SuPhIq5KrHfyVDNQpGz+N1B+HjH0nZaBzyvlRQcCEwzso7lfNx7rduPB25DR8U3YYKIeL7rTJNlcN7heuTI0iPP8I40S7GQsDBgro7vZHv3i4zmaDTajzA2WeBuvy+YisxdcwIWv0UJjqgPkA8F1MaxsR5x4706iR4JvUuFK98m6v6eNQ+KYNvS5h0tyo0J5hUn7XKPqI/XT5YpKP++YPMYUXt3eY0KZIcluQYewIbQt2t4OtYKAErFxE+YPcb3sSoorM0psU2NsW2H4pbw/X+vZ4xFvW2hTPL/EGD2JxlAxjqy6l0k2Dm+BosaBco6sFFFP34QUzvOow2Apay6RbaCjWfvz61BqRlYHUuKOQilj80GdS/C0Hb0Y7oNLPMp52nTMVUr12vHThkO5wA5HpZpyApsD2+jX2PYEDcgxnh6mF2CN42NxT7MByWD/Imk93EG9W7bib1fMEdRb8WT7xikm4LoJc2nW51F9S0zohpPTMWaKF+JWTpEqZLvJQZ3FPaaStml4scciG+4j6X7CDg01I5EeVcr0g4zANGwGvI/bbTTplw29qnML7z1E1l8cFLhHBoalwjxVz9pUEdqiGJwag5jzpijBcZCkxfgF80YchOSawDVhRCEqTlCoC4ywi0Bvq63hRrEijvdxqqypBbuIA3eulIW191jyCYMV9+CTIigG5Z2YKbZmnVcbFP+DbOL8hYuKAWbzZNfkgZeQ6Qcw/T/tsz65p9wLLkQpDTo2IefAimzu+RJE52FNc+iN4QVJB1xjaGt9mf8to4K+S99Gq/PBJ5mXBxeIULV9hqHJdDuGrcQfuirOWSGCJ3E/szftkQJfPAc/L3PKMkmu0Xw8X4LtMVDbLRwQu6MJ1AEkc3WBdA4ukf8NIpsvB+qqyrIkuGNqhdBNEcxStCW+8X/wrPAZu6xmu9Kvl+yswWeIo/sv/kfK/q67OGnBHCux7xvUlOIBJJS0kRTVD25LxGCCG5W4Xnncks7ULHTX1GDRqy8/niDsyzanyazOLvk+KINmEwWFeEb/KbrYB5bEuIpGQ75ibKJqMjLtfvq+m0+k/BXVv/UjqEyrp7xUz+eVcp814YGAjxVqqkuFb1efhfvz0N6Krpjqm624viF2AO8XfW4CtLJOyJeapn9vUsl6rXC2F4eOnxzMEY3mzGiZf9TKYsPo0TP/bK6sMQbnTs/uE9ledWc8kYb4k40vgFB4hM3g8s5hDEiHWatb15arkB8YGFpVv8PMcWNvPcDT+xQRtE2ExdINmpnsRr89WvEKz3ac8UeVxBtyxeWbWiLlE5S9nx1F0PTPfJ1tKtB7aGeXja3EsGuieY3MtuLbtmCSvQD2xucwwl2yJ1RYfQa9TQzPlS8O+/ClXoyynL4LaXSt8T2Gd/Ktj+Z4ErjPinPQMRdu2QW1/t0qnTvixxtde498BokokeCDh9IELuzr2YqFB9UZukah/7TJnLt4+F7u5N+b3THnGU6+aDtZcDNB+irlHNLNVXkuZfEAB8ykmJbwOG5gFsGeucc1AhKAAAAAI4QhybWBgJYA0sg+jQiy66bvWtxQQxJOErR58s/bKeL0rfx0m52ngcGOHxS6JtRnNwHPHveL1fsqMPP1ssqRE90KTXf8dUiEbtUHVw7j+LsUQBUtvnA2oX4vfCwG9GMqVO7Uljs2alH9sB16B8WO1srgIgmHdHRCCPL6u+DDds3Az3Z5IixxYInwhNqcBhFhzRQzYfqwLSy68WWsfcb9TctBRsQ7OzewkKZh3ZfaNPygEdw0GJthMDRvLSB36h3dmwqqnJp3VYl/dAa6QRybQLJlFUWMiqyn+LjlzjZPnftsRHX7IT8qlpQ3MbVq3Lb5C2jEGO4+jbS6Z1O6jyJIxKbjGpg0DZZCs+MRPGXN6wJCVlfA5F8IbVb2Wz1jYsgNTHsw3CtnDFSd86UjUOFeSyAiqi0IAAOgiU0NAKiz/tse/CtIn43XmXcNNntEVtERP+DgrGaBQoUI5ufiZ/1+Ts67YStk23yYABKxPFScUhwv1w2Pg6n7CHDA+V7GX0zTpUpHhZ1wPTnJfzeIN2oIdPVuh1f9o8y6GWYjq0E2jmorVuCC8GVXOAt4yry+EuNv4lRRwjsDywASKmlND2RPMUCnwJYxNooXS+13I+uprAhDVdAkA7mgmcrvC7lWeFP6rd79ElpDUOKE/Fn+uCv9MU1gOaAhQIWCGE2ztgIZjwEhp5Ld/U63VNGEhPa24mPuTfz/aVFZ938yD0JM9e1Qv4A5P4Au+FqEOrEDqimYVuC3AWEr30l0QsGRjsJJL85JH4IeHnESnPxqMpxV47In1M+8fdUhlzJMBtqxjCC0TMRnprP4rnqVR+eNmfu17wNkPfTkyNLpo3k1Bsd+wxYil4IFwO2TlSRJjyy9vhXQeC7GD0OM31tQ/1m52S7nLvqf40XW0IjlHdOZtJBh0gMpcHAQ17w++5Nh+ly0nrIoHS9JcEpd62JIgy/WaYsA7+OgAdY5j2wM8VLDa4hN6tZ4y8sgxrKSAe9K316u3GWdUzBeekZf8N7VkMcg3lgf+ilwy1syboVyMZU/DF2N0IARoFykdpXnd/M7xuLgz6AjafjVR+EQGjc4E1qU1jOurTg+LeKAivyccQpEapKmxM0vk+Y9J/S35RMsnP0DkWrKsYVi8BlHBvwiiF4Deh5AY8+2IWJo7yNP6jx0b3QZeTh+/mNyS28XcqRUkBn0PfyRnH+yAi8sO9AaCYJoJtTPp77cHLA4PcZShgG9bxj+YZ6QS6/FOLYTG7I19hLrwsiNttFRtJ/FXYZxJDRAVUOFyxlBOkepzoDkKP/tGcVu3eUa8NwuI6iJOLDufpic4qFCDza1gYXO2s9joOBZTHhNh/JIX9X8gViPiIeAtVMEe4OZd9X0HDFguesCFYKcMam/hDzM85Fo2OC/A0+KBCIvQVTpvqH7f6QeSFKgxuEy7Q4sRjUaw9eaTsw6/f0G2V/3StT3sWEurF8Lpj4u+qdnT7sQGcS4E5zLEUYUJBVFrTYy+L7fkioo06A/4WubGcHjtQhRpFGAAvEWBZ2WbigV5ieKVGVC8OZ7Fv8ZKZ/3yHgnAPYuJtMi57cCMeig0GFaQ5QixnX5sWDA81G8hPduEUK4GS257A7XD0FxJsPqFbzSH9K2Bd68qItDJdv7eWgAKRqV2CP8Emk8Y5As/4Ry4TAFhD+JgYQwOFy2KrXzeWv5UqZQI0SPcEjidM1JtKetkMmHRCdkwhldnLVEQoagerOkRYhOaBbjkeTWNTjENyLb7OfCfsmcbyKeB8/vJtNPqLsgKTWULlI7CIPs7qHayR1pd2ClzmQTGGXUDgtl3jRRWl9VVORWQXgvKbdYRb8Zm7PZUQvsjHNiaanjj7JSL1J6XMg1yLs28PiUv+EHsGMi+yWjEL1qd85c82xNV2/wIw/eQxsfJusKln4h073Ip6k0+njTVcD/oUQhWZyJJnPrw6RhzuujlsXk0+9Wy3RddJg0vtZDfrDkoI4SrjIDn/7lzPm0mYR6e7TmH/nFeOd60UtCKwnF2fdBsy3eCW+oBbRzKqKV+04iORMYr3mmJnO3YTYvWstOtO9gc4j0IAC/sAWexVlwj1FKcEhLSfUxOsAxeGilRiyy+wmD8YFzTEpWVYcqAdyX0IdAsXOrUO45yt8O1RlqBWiMK9Z6ovGKC2RVPWokbWz7eAlCS90HQTwScDBbyFvQQ0s/Hska4OW+Bhmvwd62ppCjtgD3uUqlclPo/C/rJ9kZBkMSvso7tsi4Z4k3KIUD/m5wWcIxTvfsf21jkzme2MjvL5nCvfofrZ0+K1Mreh3pflowEg78SH5+TpfQ3XtxgdpdeaIspH+wxUIOzZ+6+U/oWxTUwdb4BDd428yoyl3Cv6pKzOGqkKdemnjQKx84yvKl8N6dAQ0sKTu61ulhtRRLKprqhbqV1nlYcXVFPY4w2lXMQi7gXbek77QogmHrbtNo6//8JGcvchomb0hEZ8mn2IAxhKTbKgaBfxNWUy7zrWn/5///zv7ESDyPoq3/xoq4KkRQ2mv2o0Xnhj4wDzoRZal+Aq2TC5MF8fZBXMIFwfW8nvE0dNCSA2ZgAAD8yI9QDQS98DhoPEsKIRegf9Cu8T59l9eA6kJRPbApCGzR07RbxA9dGtIyzMps9gqMU8VmDQ4UekNUY8WMBlaJWRRFyKGbn0IW2dfpPJ1+k8nX6Tw+ZJnCMwJNobKtBfuhFokfzeHVf8TF51WpSJnAAn1MC7D/X02xfib0EnGAbUxXQHSnnPGGQoE9iLcbJEUOad499Bvx2aEgV5OO0CejTcjkqd4nnSRvUA8JQ1kZ0AzXOLjykx84/omWNZfSTYSeJfxWn64EGE+VzkiGxhGjosrA6u5xzFwwqVBxTlyJ/Rg9lEsQ7JXHXi8jnjJJ/uHIsHfWfK6wx35+4Lk2NR4w0KflTRWi6WM1+I9vuofO5D56OpqbwP5h/kTI+d8zyy/APTB1ue7sWSXHA7aMjm5d/+eWrRQIYN82tPKfnqX2cggDeJOQIQYncXQgtz3Va+Ew2eJJONA5k77U6TMjULWb1jpGCpk2fJLeX7dviimbbk1Cr/iXnPkv8iWkCDniFmqaiFp/ojdQrG7VIPxFM0R3OeNPW8OquspljNP4rc+r9mvBHBEkyw/yVjirDL1P2qN7P3wX+k76Rz0C/R+55wI8OkO7O1uM7CVqATezOn7OBQdHatYLkVjeECqjJ5X0MIuBPN8Cu0lWLyzdLgjREoTuDMzin38UGOh26odtQ+GjYwP09lDPAzt1c2k5zSkTtb+2xyp664+cb96Tkesk0NatANzDZAHsgjmh1CQ57klPH6LQIOHUdDTMHL+9M7oX59lU69SrBtn2sGA5Q+je7j80yIgkPKkMBxoCW1mVRuBCMziRMdTFU9ASEZv0KdXRzsSe8xyYZe3Ejxg/TW6mio8SX7P4yqL/8yfeqM2TQEY9OkpAsM9mMlJMyEhEq0bdybhqoBsZSiZGPBKjsHpGGB5yjbahXU1l0Uq75AUwXlrq3bkgvu34b73al6NWuVMp9m8wa6F9vqVXyInADAhUNm24zr1cWTqLktfiiHUOsx3/6j0NBXIIz/tHkAjl2OCvyeA4T/uZrjjJDkRfpB1CFdonOaUG25AbCVFoAQ0MjNGei+JbpKG7LhSz8ToXaQbTnc4bGEwXuhzPrrRc/x5UHO3nY+zS66V5dHaG5QjltasNjGQ0Ltboogs7LWLrpTBxs93T44bpRw4YP7/vwtmlVQmFd7HDJn9JsygNtdhV9r2aaIO0luO3iz+2O7uhjj4qJ/ham3c4xV/v6nbb9EG0pWWwx1deZ3DhYfUqdJDxlrF3vZfMqO7jpKFKMO+XCDT8ZmKqMg6xxPcr69tp8buDJCuQjHVDPfJ0+TFvzERaaiB4+YVl2KJY3Lu5l5w88dLSTaSoaU7e+XjekwjcCh0G/iNAgegbJJq7UgUH6cyGlttPFIGsB3DLnfd+TrLvmXYYwrg7DtbBfvuKi+c0avzoQhjKR0Gznwk+WO7+Phr0MK0rX0m78OAdfF4U3vLGLfpLC5kSl0O4CHpGznLYBUrB8jfzvVfBuxouOoNh/Vs+5A10rnno7PMdpFbvtc56PaUNGu2daCIhVzVs88OtQ04ojRt7VDYOx98I+VpxgrOsMYNy/Y09j8EXqmfLfsEoLxLoC59MMmzlKSvxRP+/oyLPYQ4+svyQv9GVJTm+glHQHovtz7HUptVyI7Em+BVLPf8AB84xeal+Cd0iERH73gj67kl+4HIi0YOyVd2MB6iPXVrZK1dqJXxjNb5pBA4v47hlz6uW0lVkEqM+nP/DzHkNSchUdAZGcsNsvHflJ90/YVX2L9J4DDbS1WUuYWy9bVPq0MgGb4Pwv0+Qt37bJoeuMtIs4HRd0c9RISdOxQxVaty8klm44AMeM32O2KUD7BNfeK2FP4amG5AA8Rhfa2DU0WBqtwB9REzvw4J8FygG1XjYaFhjiG8VDshNhPC0vmz7IuUUUrgZIgtOAIZAQC1llbRKn6ysVLtVaSupwosAoYgF2swxegqA7A0YCcbyIO5RtbS2KcE+qY46p4B6swQazCSGmKAQ9K61zNr8zdNbgQli6s7+5NSoIGPrlFANv5wQKI6m5YZZMB4wnVhRRs9ehefS94tiC5sWwCpCIE9E6Rfmj5IEUsHDELX7zdmOARKTDWxuQOtP6cDO+E16wgeKNgxG6BOuvbwEYJ9eudDW73N5sHOsx6wKy7CrC/SeDilx34Rq+SFDlRN9r//FpKa5Z4ZyaNL75hxkLeWqJdGfUSXGeB7plWnCFaYZDMBTf6iUHZgPiezmVWvncXAB/9VH9SCo7F2sr4uNV3HlTtgWyuJqfef89iDWFnOoepxTZNzxuG9P3e9xprvw6KI2ectXHglNt89Byzix7vg7lzUJLtyO7/q8xE2HiCjfuIpThvV5/1bo9j0m+5M79x8XMP76Kvxsm8qr2qlkBayJK6HfC8iB+6cmACS0ustgptNnfT+6psSp64y3YCXXS4Ebf61YFELjG6sDPIEmiLDPPCEK9rL1rqbsu7d6qwoxmDnXp0VBhqUoStBvDNCiIyaxq+ga2zz5OZXK5H1CFo8+K4N8P2bHzVG/kQFPqZkcmNiD2EsUKPwx6QSQ7iKZ/pl8Csmv5GGmlqupQG390MuNa7HBpe+dRKdHnHl+PC5vk26uwYGAeBCI6kbJS9acbWw36qMVdhdbxI6eItKaDcyZj3j4uiBWZRlxJnSQBKQJz+OJEn5EAqvIAUrzhvy9Y7TeGQNa0WRHs8O2t+HTTVTGEBBTg+fZrI+lIO2Touyqx23dCzpEfXgNPIe+cVIZ63pIm5OYLNIEkvfmAwp7o9FCM+b1tDWY8d0KKuPnROEGu9RlSkaKL8c24jyuclj7cQnaHugKKD0FE+blQFrQ92xQltXqLsiRTFbpbVQr131KGQfQAqNfakmAKlDtUeTL1ZNCB7B8jnQBlBp1WT+sOwYv8KBFmXXvQlFiqVJ59dxO3lpRaXb2nXLZMeVXu8Ku1B8OXIrL/uxkfwTeJm8sQ9FXvApHDB74TJVe9F40MpRef/AqRdZ6r3RP1Nf91Epfc/XvzonkHVndEaypB1fq7J/FMDkfXjmpGZM/6XcsZbqkEJ/alG0Po7N95jzGYIflGsw4gy9QAUmHNkaoOKYJGiK/KkigHmhjTBVufp4R8U8FBwLOQUchlops+5CvnjNmrzBqEz66AHjNk4fh3Pjj0TjQPIqcqdAFGs3kIMJKvlkUytNbqdCttIG9cH3E5UZKN1VXYriwVWoU32tqheHzYHKsH3KC/DkM761HvfHjs08FO8SLM3kzwEweuLoVA9f6VnY/IBJSu4YsEcgcv00p036TbdExaBvAJ9xWwcz/qOEpiq7ZMDTRYyo9O7T66RnOgUjN+o/zGBVavyrf02nH1+QbMHmz534FvUzUvKgq5W5PHGLmd4LEwp4nM8NJj9QqKt+LyqsRPon9+ReMVixYPYmIOaR4moxF863JEmPDpMR6/j4J70EDEC44pl2EZQ2eD8Mk7nCCDpLka/F6JQgYkPNHJaD+ZPKeBVmqjKHckz6cVjm/dWE8uxqNhVtIEtQTMIzfiUMhErSOUlDuMjswAKWXKiETxOOOkmrFlCbLrdLfd8MTb5kg+vq6P/wug8H+oMTo/YC1yyw4DQfeI+u5h9HFgPEgtolqt6nRpXNq1x2Ba1AFsWO/2KiBDt4s3n8n8F/lYzAX3U+4hz0zH++O1tFBf4PazOsoje/DWO6NCpv2H/oZyT9H7vp8BK++VpK163uHrEGsIDoxamn+HGnVAs4N6D2nBHRGXBsJg0Uegbn/gPRxYy6RI5ldlQqcxp3+4oxZxk6aZSrxX1Olo5fRXf/JWF/VfUXkhToF/v4Bq0ORln//LlvfkaYE8SK01nOOcxhrvuN7EP4f/n1vd7VsBYrYEzZv3RBCRjahtIwZ30YkKzuF+IxyQp5edD7dNhdfao/IXi544jaqoXNqT238Ch9Mej7nxBJZPErOTdOR1dnF28r1TYACH4rDyW2+K9p2+2o2y08JkXGics5bseJQh+J0gepLoYUF4ZIQhr9O/i2/0C3Kd4N6MOE7byYb6nCsb8252hTXfK2y2wbA0t4N4enpTbFTEIOZdmHeP4aXN56BPftIEq3I5MH446Vi5QhgMHSyiRySK3mOWxC/GH8LpYJf7h6RCcK867+gZODfYeZN5vpAxFS6tNFBcbdDsBd/gXkazKBYUlXrMPHIihTFC7nBnW2fF5JTvYPGfINOAHkMrvXMPiX6Gg7+zLKGkmBxx2oA9ERkoZXeQBhpCamvwVVHg1qTDTkmM9RtxGJA8CGm7teuYlse0Cm5k8Kz5rVTBfkRYbVMpR1vwkAsOH3SnxFonw3eGKO01FeWSndkc1M4jBEZyn5GMjNkDaypwmQOfCqHyfe8XMbD+8fMyJWvl/r/SOyulVPG6OSY/KUpVKjppR/7yzWU5UDfLTBDqB0JU8GQ0YcRvu+8EwunJYl81j8zSdwpOVcAj00SsaQHSySfJVboq8LreH/+2Pe88NR8crhTfooeGkh4IqYqvSINN/RRIMFQ/3C9FqXux72qOjuGO/HhmHo+ICAg8R7SyAzt0i4i3q4PL1R+FxQyo5lvgqTIEbMgqjfzn0PkE8wW8Zgbkmww4qG1xVDOBw1VhdS/agAAJVYl7ZoS2AmY7gWuosLAtoqapVf/f+OKcw883uCPJIkRUFFPX7SsJv+UH5jT4vPls8qWr7KxV+ncC7LkONHUlzSZ7CjBpBYTrRBQh3cNz6IQtqquNgW/yJyDBNrba7bsR5MikNH4DNZlcKlxvoNDKGh4dcZ/DAtqOPHrz9vkwZLuNBElS8WCfxgCVUluHeyYw8+0lfEtuoJnt7KQSVQ3ARHvFYjtpJiSyJJOxnhNcEXHTz7qofPcrp4Kcghvwe3EiRB3ZMN67vp1adF1xCJTqf310JqA6lJ1ZXb6vgXWLLVPYZNPely2gmPxXQLwDgHjwTp2z3KNfEeYBh7wau5J4/R+6iltT9kfBjoIiQWTy4krvFnXt1BwD370s3m9WoD36yxeEI+/NOyT6NjHHgrD+PShXnbT8mBkXUtk1IfwlnFeNh4jTq8YDgfl4M+hoL0iqYB8hjwIz3MHf3c4T3O81Au0R2LmpnrfCyavuDI4Q206/XxAzkESY2XtN/ujUSmL9MpPvEPEwT7Rrg/Aom7p2Cr0EFG01uu83A4C4WTJnAs6Qyoa9vueMuwboMbyEZQBPPxPU+Z/9h1kZXDNJoZohJkVcOlPL/IbQFBqDP1cNWYh1y2tzCq5cMY5Dd5gcbLO/CA1dV+M9SjOtva5gt+wITvYrvXnskUrt5M9KXiaehgNSf3NkrwjbMnb+8n3sCfg6jfI4ZTLv1hfDg9e+MVHyVwgWpHcgofGPTDcsxVg53YTuvG5xlaTc+HJ8YZhnrWbLsWdjEj0TklGCMq6p3VxrU4QlMAZ1RM+5sGB5HebN4aLkFSrNCCsq0RkK/8+ILna62xTgcmtnnPBVlX+575DdcOkagoTLb7ocd9hLxTjr+qMZOmKRh9CbhN3Z/ch63Qy/s0ssxUqOjWs7O3mwcTKN8BDne/cvC9yqbF9gUh0CiMSUjx2ia42I8hSxcWZsoRJpr8JGBLp9vHpBvAtmMVf+sS06vT6Bm5RFlKq8fngGZwSyL08nV5rpcYWvIT4ADAwNkqF2yDbNABazKiC03PwLPIUrKmPw9EUqbwSLVbq3/fC+XE/zGbhJ2T5DmcXijCBjrgfaRC5NE9kFHwjjJn0VMIVNIlJNMyIMKtCArxsIIl137xes+C4RLiC1cmD8cc7L+p8dDQtEUS6gNZxiVuxr/xEUf1j22WOEKbJxB0R3+D3I+yMciPoTo0zhjL9TioZZxfNOU0oweXQjqAglFM8nQOoTuVWczczpskamvqpxw9c8u2bRniggrLa8VmfwOiafjxKl3uOASU1hEjdjR+MSiWjBpLb3kI7FT5oXSfATxQGb3GZA7sBf8MwI4zAdb0OwYCyHAPIqAxUS8gIPknFN4YLJmG2RYynYBPuUfDSAvalBqMAr153Ej/nqKKfcF8BOuY0oZ+nJFQrL+OVRD7Mgb/u+MUA84Oerl/ePv6YQjiOciHgWu7Qk1Nez2ZgyFqtDFeNj/E2CvNTTpWvhkXHauwUGhOP7CHe8iGYMyGWCAhaMqBNfz3Y/ybKBf1LLFSWhCXtJB+zQ2M3rW8E9bn2YgO1hswiYNvIF5oDTYsJLYkpLdeUcSn8+iibXgN6XGih+7hc7EtAxgzpmiNxkuaFf9rTKdfwVDLJa9aH8UaOMtBWH1QCRSL6ELT1M/UbG05JdIS1Hdc5FPrVM+3JGuYMV17qpyaANCBu6efRcCs1Si9ZkuTulN2EIvMv1pFBuogo+U7K7ukq0gPWbttE27yN7FQgSr8s3PpZ2O8D/JI/aLesSlAzNpTNJfIW/7zRV/KQh5bzM+4l62a5vMrHIv4IHLQ0e+fzoa9bp7SjGJ7WaHJW3PMTaenmgEN1kb9H71/4zqyMEwvajZyMg8Jno48d1KV5EhhBr9uAZe+09d8TRLQpmKcsUh9eA5ySxRtQz11LHNet1ZDahfZhjibFOPlBAsxOwF5W6KHZfKCXS0oPBEgfDx57VOGqRWi9DnA/Q53hbkgdYCgrZKu0+T84HsOeeZZmt8BJ+Oie2W0L/IMvKmr4B/Qr9i5gHnEQBroYlio4tmQpHQYo0mSEGWe6F1ZI+ZuwjzLCaEL6F191pBMHgZWP00WlDn0bNeMgOQpVsLXGB+Q3ScfIA/1mhk21qlUzAMcIEchYXTj7rEVco8erWYxdzB6fqgFmW5ZA3QtA1i708OI1x9AD54WOYS8SJyuvdsfGJa60T9kAKay8hKLS52Yu5067/NUuSBTtWhOHKDdVC47diOpQOYCkJtuccpPEbbZEhLFpflFHq43lt6IIyo7QQteCJEfQPHDE81Nh+DVZ+8caovfmfASMa545O08PcX7hDmUdZedN7ZNyqP4CUH7KUKOJleKOSFhF3w3qTI4W5kY/Gfg8SEvVFF98dOgNu1db9DDd4DCOXIJb1/Ahe9UqtW1XicJ3RfeIuFy3kG86TUNQkrvuNl7Ahzekc3lMPCpb7gxQQK71mHe9FvcBS1rcuS3E1jk9Psg3BD7WELJmAJxk+k9ZBVMw8AYFd4jCWFVHQhzx2FjGLudY/K8AbkoQXScxXIPnQVUA3StXzGfg8XbVOrf/6iPD9zHk1y9sQCd9rM2Dx1aXHJPCpoCehFB81+fbeQs0Pxktk9MkjnZ9LWT+GfY7vi3XjSkWuQe4wuQ644N/MbZyvUL6yhHJCsbtWWRFDuf1CO6uVO+UxySWYLTaS15lmHAhqJzuVMF0EF6tIkam2cgOti+T2zcJoMS+jJae/pF2rZ4g+pgEuJVYUIxmzvyBX3WKY0Efv7acKBKupIliVIwBMFuWrJy/UJbjT8K85LjNtcUqt9oE0QqwWyxtVjAH+W6hitdsjU9xina2vYGdcjGkIJXIA+3PgQxKxBGhi8BQeTj+28iwlMUBVLpDIkg9wRPS2L0pNVt75qzrSPBJK4Qe2CkSy6Uj9ZYody59540P6hb0TFxx7eohkitnTyqwOCUaC7lrCQIcBGbu5gnkx/EFdJnM2ojXTtVH3DZLf2za5vIX40IM+QSyFVLTKOPm9erJVBKZx2aumzVMVV6AbJklmNKiZEnPZCafYHJVqoAHDEI9N/yJKGfKvqmOPO3t85Zi6hk3y73QEGIjt+d1lvY7TimHGHjCNej2PhK/M6PajZRoLjoXAs6I9XLN5To2TtnnyJ4kd7MkrQHzDF5FF32AU0Q4MGgUxFAa73s2+PQW0nEFbC39EP2sP0n/gtL+JgfnNtHZGIUwh0tzDKKjewIlMlBwetCYDf5VtlBQZRrJ4zhLYv6RbO+viVyD5t0+9wn2nYX442vgYaNi0PpWPZN+XM+8bqbJzDsEVg2dcIKjObxuzzLoKpHn8sDaimxgHPHgqYee/QRoL6jzspRbZs4cwe79fylMM4mcEsr0SLqmn+8PzLAwyDpcwfbzCtFSrskLPnYfykAki7LB8jjVya4lMFhpdnvu11M3SnkcWjK8D76YW//3+QFNf8YNg5GhXTnhnDB/26uuumGObZffqQmeBvS698eYhDxTGVMT3VwuPGtRDhA49XXRY5OOlk1xKD6V6TAgZrNvoYC2YiDP4D9LYD9TqLZtieTfceQUF5mqkzNPz2OHuxZOwVdqAdvYh+i6VORIRwOrc50gGbXZZ5cO9y6kdo2tFaDJfiyEEcbDDqXmcjckBOl4ygBVJzX2RvbGIbK5+9zUI6Y90wpvAqc8LDa49bg0+Bfp548sCf4T3TsyxPI6lX1ftPz3j4vaDm4RP6sCVjBpwTT5N6V51BhEC6nTQMvdXN4JFnCFdIlukh8+2YLVydULUL7MX3MwW8pfQEbVb0naxuK6PQzljuvlCfQzUP1CZiTE+lpHeuAd3mpuyNNKxxvheQZ7WhB7Y2o7Ij1jscDdGqNWtrnHP/amKc1a1d9faeklRW0tdKLYB6E16xKf4m4/u4lf+MU2Ko1kB/JGnvimjOV6swUoIlv1H9lodSS3vdjyO8iTRF4V3W9XWXXt61HCQlUx63WVFu55nuk7N4p0ZOrjMGdDZc+nEDx12zDKbqd1jV4HyY8ljt0S+cXZV54CjJ9X2B+5km9oG4OxN6IQ6nXyyEhgV1hZdgYT2+uvSufGnhBDW9Z1CqT2eNKjQZo93q8JJ2YTE0jxb7KXZ3OixtmKzQd1AgkltnzDWcMIsc+fBKntqSj9I1Gr4N0EC2TW3J3xCFQ2QAucvdpOUnZ6fr1Mgaa/bIrh0MqDfP1L8C8xMCL02/qcbx1/k1IfWv5W+TA4pg6EiFm5z8AWK3BwMHAMNKDi7kWzbAn+EahxyzJ1KHVXyS56YLrIg2AZfrpHU45Lhc6P1tuQ4UDR2oOHBEv5R7gUVjX49lczWFG+Tpd1vsYTJsssUcrjjtWXCTsIoGFQAzWSwTMkjepM5ggwgn8DfoI71yjtrIFFVZhSD56q6QCjs727hqAc2aYyKArtGNCvkpgqaUwS469UxVU5VWLcTdihLNIf/vxTW8jbqH+RgE3uB+19LQjTPhFZ8DlmTx0hPqZbwUKA2w02UHQ76EzZ5jCkDOf5mUjY7d8BtDeaUHKMLoc8HUio1gGU1aQCials/Q2XYfJFZwY9Nrfbw8AisUGkzawofc8xKNx57tvY0Uc+mvnOBUEBxZmqBccm16uM/1lGACeHqAXgpWvWy3Z9JkcZr39nUPu0/RwaU8zgu3NJn/XH/Xg+TMpU1GoVCev8WPhopXdg4+wqamtUrmVJr2aFHkq82hxp/FhVD6LtnA2Mlb9RuRx68YVQWTf55FXGmfKlU17Ifd7IXJMEN7Y7IZ6Z9ykDkodkn680CMHSEjKqLmCDqIoQ4B+qTjcTT33/+oqynd0vOopqSgoPDIErPWJ1TGM28O56ObP7Futpm/0vbu3kEhLunbZU5/CBp3Kx3WCMsk0P3Wpdv2BZMdd0Da79PvhkDKJz1PzApY8UXpIFWMMOmLACSV83zuyHJUcgmJjDguUIgNzb1ZrlX84W9HQ/e64CHdgX93RXl8+eJGj94eqcP37sfkYO88HWCnjIJqkJN9DoAoam2O1qbmCf2ChOV2I69pRh1MyGzESkOYAhfuMJsJqU4DIZx2i/wdRJg6Ra99VDiPM84ron81m4Nc7wbBkf1nGwg0hci/SGFYDDA1nuc7DbddxdUOlpWqNxPnJ6nR78h5dX9aIvR4tksprPTdeFc1l/lrXNC3h54feuIVpV23NZqTbZ9/kjPTrVD+dtsc0ni0ePljIvZ1F3Ik8ZI4QkEzYM9wRFZJm6MDsGV/STCLTF4CulsndPv456dh7TTLTbeu76MWoIXSuWp1iEUFgUaERYpdL/xc2Ice38rdxBym3BKwuPPXWica7Qzgk6HWk98k4Wv6cWPpOdGp+qJ0apPBKem18CJlIEK6C/+Ru+cu9cc0xFEn72khzx6qiQM13ktlq5LrxnlWeNMPJwlLJc6/dpUBl1t5pCDks8oG1c5KIAQTZF8Ki2CY2FjuNerUlxF4C/UtU7j2Z5tCdVrWjU88IuTwVNfpq3P1DD+21ieZ5FCUWNrwrsEAw/QKRFh3a1CFsR5qB/sWTQfDWQthJrc/tXcDOZHwmiCYaXPnr7Sp+Vl+nw0zCWDpCuHVyxJVAa4kyXL0kKxVSZ6ofYc0VaztrfY+F5jqAWOXIwbY/a6M4zm8tXr4DTlNP12Z0X1w71POpid+XIwfkto4+VcFTOGql93S0t653M9A5yr+u5gQx4csoOUf+liu0x4Tdgh8k9IpnvfW/sX0bM+rBV+ioBad/FuojDiPZlh6FOjNg5qH+0j4j3eAPYY2sjooWmks5cMY2GrGPsxJ5iypqDkQ5AIuZAwZmeU30fd88BfD5KBwfmiaxH4FB4gtmEO3LaT9R1dtr/KncF1HONYOH35TTlt6iEIydZQ+i4VgzzORee+HWiBbV/Bcpx3o26vqHlLISvd8kMYzbv4rKdP6fHA1uzx282e3ZzLgFjo7C03Myx7+UQCTHcqtntMm6QiK2wHCn3CfoRdt9+qb/EmtriovSm+9+qcQx1dseGZGr0S8Wm47/zHkolXTmdrcB5NK50mAtquD6Ol99iUHsOtFECjuMb3F55p4Wd8IerLK0ncCmgxfOUUfizDHaN5r31qEWJF3GhEBKc2nI2UQMhq4nXGQW7yrmcPaeyEjAccfwuH0T1j4PcHg6YfWo/MZyE+Q2h/fS+b4dYm8sKPKPjeOUsRBCmx7fci7qVwjnY4F51TcEaIhn44QXqJzR4if0UsXFQc0e+gKxd1GbSVdGBmAQC9xqhl8SVt5x6j5YsXLQc7i9uUp7PMRyhw3A9r61qZg803KaX/pweQuiUlVbPrNcef7QPzlN15tNKLYDkDPlQBLuccexTG2r9gllJBV4WrIk5A3N0Zp2rzICimgRziTInHQX8UvWbko68wpGkpiRW2iphRDmTbv63JZBEZ56F5r/7Y4C3C5X9YTV+aElSZ30OH0NLIhpCq7YrBvGYYMW2Sw1cE0ikZWYnPQKxA/GV7KRxK3FFOUvVmoWp9ucq2HUoqcodY0Sa/A9cxI/P1nQtsooOOrJ4S5wlC0vafJp+0IiN9WfvwLES0VIvcfA0WjdX6FLueDSwAHGHG7peEeY2VxxLHNx3PF7fFfd40GVrMlSfhbhokVHa4hQ9EUDxrv1SCeYENVlb+du23OaSOR+kHMuKoNN1OKYoMWB93IlWfiiCgmidOcQETq0YTz4kabq/JI07sEMwcMYD2Bl2AOKHqaAQMnC9VNmdjLOMvOIkuxr3WiCx+vgWanMnL4cAnoo7zX6OHcZHiUzFdjNXxyNAZwPFuZ/V4dRkIygfWESAV+TpLmQY+F+hoSOXE1Oxyz9ruFmc9ZQWvCh0NV6j5wYCW7YutcN6II9Neug3yvkUQwbFxTgeXbysXcMMtOyoka/K+4O/uzjYtriBsNeRmsu9gnbfOGzpsMXiiFI4rHEBS063IrLfKMRv6t9GoOlBDuWkYSQboFSCB0/KcLmMhjPBaZXH6cvcMb3MhnXrN9wZ6dnH5rlPBFDzJASIM69itGMMMrluQ0ByTrIoQ5WdSe2k6cpvI7RiREbWmzCD4QhjXT0pl34LfJlBjInsDkQNID6ZHCTof0+K7Zb78nxDXeeFmcDeQ0A40V0cxJoB55tFPUw3NmMwFy/K5OKOQqqtNpPZ8Wy9RAC89KHaiSfe8XV7wOoTiQU6SpcoG5VnJBlaFATutff4N4xsvzY+1pUCrrg+qXNfuSk/zLK29h8dxer9mvDmWY0ZEmvNYBjIEQsXqpQ20oOtczJM1/B35CySS1FeZiB0RKfRWYJU/QmgML7J4OCu02is43SamntYQH4oi8jBbKqWtl18qAax9zECHgMNh6djLN/UmkoQA9uQow6HGVAWjpbjPBZul4rquk+4jV2uiw4okUQ2DqPqH70SaTKrp9jE+KOLiPzgRzUmLAkk9jxe6eUu1v0qOxwtcOxdK/oRzjfyXaqWfHBqleadlLKV4xKGB2nl/8ynEwFwPd87OjdrhaKFpNof5aI6UIEVi7lgQ6ZQy7cZIFUddIGMmxkNeaBMTNyZDXmgT6DaTuJUcV1epG/xBXVFgGF+iwFkIQzliIfevD0VkgDBBIvyiXXLJYTFh5T3IX14H9idLgWE1tX5eiI8gvcR7AxK9VH/uWdYOkAW/2wa7oM/q03svboNLC2WjNuWbA6qHCQPNrW5QlTsbHtC8Y0I0YSYgWQ5t6eBMtgzhbvh8qL9s2tL6dQSjuIJKYnjiMm1QQlv+Kd3CmAi5AttkZ48CCnxilZZ4H8alPduJmWPbYJ0uED4nJfJulTMBw+y33UtFSp2gqHYH3MlHdWQNvftGF6WywcofB8V7ir/GSajZQDCgLBGH2xrJavB0u9xIkhLnh+uEAGmtb94i9kIfI2f101ZoFJ08Bj3CEZtxu5xi40RIJ8TJQGXCRgHIe06ESA3xbysGe5FETKcznhaM6TrI+KZV/28VGUw8ZMWT9Mhci8wamNpC5h9c1g7r0Kgneg/MvhDtoK1H6vehFg9X0BKjG83nSv+3JaAEGuwKk90yZ3m97KkiiN/PFdAqKJ90HepOhM3i/iAiQ6NRLTUf2i1hW+5XPgkO1uwKVo+Iiwn5nkEhWl1/O/llT0DbsEygtgo75X0vh4IRnrS+ZMy+L1KwKxorupDnTH5EPHc16l7v8N+ydtTtmfB1YRRNblo0rPUb/ykED/Q5UaZTegOvBbSRWPm1/HWbsrwCEbRZvpOUrFko3noGYI6DkgpkbgNP/KT/HUTfl99LiMMxz3ZiHlzGRbKWG04a07+20L9Huj051SVw/nNPf4Yg20bhCN5znDew9P5pE1XgWihOdk1kh7O5Wplsm0YnEiDt4/+OKO+OHEl3vMKtiskw0/5uBnslEqCGM8MdviR/+4VwpbgLZZxLuFZFOklVRPJa0jNduhQNFy2M064TUllascfAtzkDUSkjMfCIGknkALEqDA+S6xHTBPZ/cYQeS4mqHtSMYsvExfD0Ysfe0W8eaiBOgFuQJ6zCof8A6TUfYSpgbbqAQjg9oe/1Ty/SHTfN9l+CKPpAOix1AVBLsgKAKTgIdUdYP8HBN7VGCb8RkfOVcio/ePIryoIV+jaEGKLvIbbIy7sFaLZlyxTNYbWWdLPO8kZzCaByRzXnowHR52spWB1OheRUtKDuENf3pSLNPosXqSrzpxXfsuf3FMrl0JMUzZmIYdhYZH2ilVWXORUDgL0zBc3jVik/z1gpPnvkC7i5A95tFqiqkaGLjWykThElBuCUqRI5AO9ggJRRh2pIPKJMZfcwIFQFcuwwSbrPqe3x7+AAtgHjINitHeeBGho8Y6lqSQiqaakWgn447q0r45swj/eP0KP7ydJ3v9fo89hC+mgN5EIH9PNIP8hEw4cfNm0pmCPq4jKmLee6jzlM9KwR1OrKr/yYi49mgpG3sdBqaybYXEqnMwidKWv5h1UaHyi0VD2rwGms52F4ELK9ev/HmRCmb4MnKBB+3TQ2GIl6iwbPqbxrX/TxS0h2u+utY+OGK4J/cRdDks6k8P9/uljXowkyg2Pi2++NtkzcV3KaKGaboM68Ch6JaQmTj+Ht1/d3CocU+ARFHKDCJ4JDsTIeN0Fyt5/5+Ob0+yQ9SV+eOP3C7WBZ9hubIBGMFyILLHCk87MJK2NSrKoV3ZYA/RZp2BRZrsHz/j9JqkFA+URqA/Ukp3fbo1a2/lNlNgjM0L85iEN2tB/kiiFaO2MZ4+ZJqRjyPjKU1ir78hL9cr+JjXCpxBQjIBWBGgvt5ynzN8MxBgyw+WSFJxdRDjemXNedp1SuG3Ne6o6qeYqtpUuyDr6WJqsw6s75wq2RGtW9RHlT5Hg43orH8WTXGjA42I93bAXk/1vWPjNY1hrj5dUh9LFDawNaaU5omnI72VHuPS+Fqy7bZPhcc5RFK8+jYXlp6vxUnjYaKWdPVPpueXLpoJgm5sENVOTQeyYeyg9pjUJ+8Ulf0kF1QBdwx9Qn/wLy3FN6li4DTYiGFYoTPW9pI313Sm5vUni2Yr3zWFeu6qCPWz1p32XqXLjZ4k89L3FBhV4DVQ+b1vUb8N1HALeIAjL7SJCO0O/e5bDLKF3qdpxTMzr/ixsAe+2wu08VQIVx33DuuJ9Suzms3Hwc//IVIY1r/u8el8A75IeGGU1qd2uvrQ+zveXeFHlQ80ZeCRNWoTUM8ObeT9RiKQINc5xMoFpimuAFyDmfjZH11K9JIWAFg14IkCAkdn7qWq+Z2u+xHTslPLvXHGKZ6kip/PpP8FMKLBK+qqYYVHvNejUSyam2Ujyk6dmtFgXMrhgJNwE9mQuYpSn/sHxqbF8cTUj//InHGBB/90DsfFSNN95vCQl7I+PjplYqsD1GZoVmO/kgD7EugaTwFG/FfJyhqkFWYjBaObmgjNPNVzawfddNFjZR/KtAvwInjLD41iSq/9LqhKHNnNVL/y9fMqZLZvxbIELGOJfCw/MCxUkMrW6G8g397d7av7hnm/vJ0v8zrSkJ2adPSEbLPJa8vHcSLDXrGmEOJ6zGC0GGVrbWHF/AODMN+xTCIoNH/sv+Nwyq2b8sU0aXII7smqF6DH5MMmq28Ru2bYgL5tziaKhaEKBWR3Ok7m8rJpt1Jnih1U02vo3pGquFobPrTmJpccOVTzsOP/ndQeRMooDf2EgoAK+7r+z1KdSpYLWwaV+tTbpmB1MvfHBfc01lKlSIY0+t+ChUxZ2LtnN6A0YhQBcOAtWO6g+99sAzYMt0AQlPreo8j4AwYJogEchDm1+xlNXl2Oqko4ZgWKgRWkKVQ9CTeAlVLjdrPaFcG9CL08f6NwRBF/eWz6hTUPJeW7dOLIzmf1QxCfvdSa6a6Oit2saEcYCVW/J+0hSsaEcvPIswgn0CpE2Vctdrqh6itkMCdPVGjh4kSPovtQ445vJz2EQ5uV45iJoDwweWXGEkcFifc8o5xf6kwIS5OL0XCiaV07W3fOfr7EtulN8hGH9dVLv0AhtTw9TlGC+36wvBlY1Kul13+ErL3N+iRz1J7rvnJCzbRMyRH3ivQKOcHZTVw5n061VWHOAmH1pyYvq2E2uJAzkOkvB0Lw5/6BV53D7h87fsu7WP0/7PKPdGKZUexoiwO6EhNPW7Ev1SQKCt26NJvxCFvkxTT+ctQ7uaEnyKnf1w4//hCHOVXZjUb+Gjuoa37Gqin/MOWdLwApJ++EP5miUTLwdo/5FmEc+jfaBcpm/bvMJbOqCtGUl8tJyFMDTjktjOaDfIjrn/IJBMk6ovQFNlA9VAXQgD0+bf1a+pDlq5RJ15+OyntczjXZoDeBNCRLFW3oD7lHwCTSVDAKZ2z2vQEfB83f5WHBWLUEgYtIzN9x3XU930K/RvLnpsqomT+DecFd/+HhL0lYWqBYrJ+ufgwDqbLWtOQBJDm/MDEgOU4Yx/nzLg0Wpe+0n73yhO2jhWOjt9TNxkX/Zj1kpRHltCQkWPU/YEaqIK8isj5ckWA4SJ5IGjt8h1XSsoPRKRY/WdfzP5AISZnEBvYnbtJanxACdt8NatB8MPpFaUG6usMGTtxKofh2InqRC6v6f3BSLxL+ZzuME0yTi+bLYu5QYZ3glV1lK0prF3OZ7sidhzcUMl9mSgaTfj0nb6MRzovnpUvO9vl93GnWT51zry9VOBfWJQ+UqqWq1ppr6+T1AuGSKRQ5pJPl6ob1GrquUCKMyyu87L5NG0wiyi5a0GazpKgM3dMWK+oussYi6UIsR2CKaye9xoZsh9LbQkfJ12B7Vzlc8JvB16FDMQbbVpUQ68m+4BIzM4sBmyRWzM1VPrHzRZgmLvv/p85rFqZJBtFULQjwyD94j5zf5fL8SeyQq9k6gKaJBNnxpoBLnru/041zQkZlhT5g8MHDHZRlk9H34/WrDQ5ZJDAnUM32uq6VIhFMs79pY+5wy0KdNIxlPCu7ptUlO7tluP6juC072TQ4hP/nNt+z1oli0zZm79HS9JdExideW1JB9VJg+ePVHH3Hhv+t3SAGHjBKSI+WlDIn0zN5UPcicHjhjgRh81QZzdkzsmgkgE3dyge2d4qtP/Y6EfymqOwDdnVDyiLlFc8g0CFbKx7I2IWRsWjcG0NcCXIxGj32UsJu3FUbdiemrE1ABSBRViE8ke0uoPf+HqmXYUJYeAb9UgBIRJ/gFJcK0fT8uU6MsGwVl1u/nYozP059E9lQ8SXBfYPl4PPWfYQ2tylqnlPI4VsoGiMM3TaIjCw1LR8rMG4UKHyQ7D54gLYt71WVsCcBGw6wkyHzmy0xvGlQ/v/rSdZKaZn7QQ9DpHvSpSWdBtoi/GNojPDfV3skCnqPmgmcHMDtZr0+EDXtCbO++4/JWUTiRqIROjySbaKA1no2CvZgEY4J/UdGlTentUHnKO8p//wC2QrBf0L4YXdje44xPkT8i2InrguLSyfrJFyW8K6iJQhqj96FeEqcgyT6k2bDg5foTamhge9hdAe7OlyhBuke8+KDupBLiS4gNbRFvuQaxVwETQoDfLXy1kh3oYIbJRgKSPGdWgkg8KWN8liK0nePyrOg5fHiGPkqbB4iGKKIgFjEFQzl6z1CcwOW9Xbf9UUDNFyuwjtfyW1SG4TU4TSF9dNq/pLQZkgPuX95c0BOEoNxVagn4jBmyxwvdG3yZ44JQ6sYrP6IvYZ+5bGXwADHbPdRopCu7k3De915hieKmfL6VvlhHc+bdegAoTmzdkAQoW95xkKhU+EyzMHTscVbFn0xCpg4D9OOLgtuYOhWJy5hmlb9rxNP3zWUebH9i1693NDcMUspXff04XDFNdVcheHrWNLcNj8NLJVy9/aw0nmANEk7xHDu8ixBLpG67+F1nxpB2AENRaV8txg8AAA";
const SHOT_CONTACT =
  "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";
