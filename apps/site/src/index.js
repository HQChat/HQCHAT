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
 * call a font service. One script runs, on the front page and on /protocol: /live.js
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
 *   /protocol     the protocol write-up: handshake, ratchet, wire format
 *   /crypto       forwards to /protocol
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
 *   /live.js                                       the drawing script of the front page and /protocol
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

/* ── The server, which has an address of its own ───────────────────────────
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
 * in App Store Connect: version 4.0.0 carries the new name, so APP_STORE_NAME
 * is "Frncaa". Whenever the two differ, the legal pages bridge them in as many
 * words (LISTED_AS). Where the product speaks for itself, in the prompt and the
 * footer, it is lowercase "frncaa".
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
const APP_STORE_NAME = "Frncaa";
/** Said after the product's name wherever the store calls it something else; nothing when they agree. */
const LISTED_AS = APP_STORE_NAME === "Frncaa" ? "" : ` (listed on the App Store as ${APP_STORE_NAME})`;
/**
 * ⚠️ The day version 4.0.0 (group chats) reached the App Store. This is the day
 * this text was written, not that day. Before any of it goes live, set it, the
 * days of the pages this change touches in SITEMAP, and the dates the legal
 * pages print (PRIVACY_UPDATED, LEGAL_UPDATED, LAST_UPDATED), then run
 * scripts/lock-pages.mjs.
 */
const V4_DAY = "2026-12-30";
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
const ORG_URL = "https://github.com/LigneLibre/Frncaa";
/** The author's own profile: the account the repository's commits are signed off by. */
const AUTHOR_URL = "https://github.com/MartinRougeron2";
const ANDROID_APK_URL = `${ORG_URL}/releases/download/${ANDROID_PREVIEW_TAG}/${ANDROID_PREVIEW_APK}`;
const ANDROID_RELEASE_URL = `${ORG_URL}/releases/tag/${ANDROID_PREVIEW_TAG}`;
const CLIENT_REPO = `${ORG_URL}/tree/main/apps/apple`;
const SERVER_REPO = `${ORG_URL}/tree/main/services/server`;
const LAST_UPDATED = "December 19, 2026";
/** The privacy policy changes on its own: it is the page that lists what is collected. */
const PRIVACY_UPDATED = "December 30, 2026";
/** The terms, the legal notice and the page for authorities: who runs the service and under which law. */
const LEGAL_UPDATED = "December 26, 2026";

/**
 * The social card: what a link to the site looks like when it is shared. The
 * address is absolute because a relative og:image is ignored. The bytes are
 * OG_PNG, at the end of this file.
 */
const OG_IMAGE_URL = `${SITE_ORIGIN}/og.png`;
const OG_IMAGE_ALT = "Frncaa: the open-source messenger with post-quantum encryption and no phone number";
const OG_IMAGE_ALT_FR = "Frncaa : la messagerie open source au chiffrement post-quantique, sans numéro de téléphone";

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
/* The ground behind the top of the page: a faint grid and nothing else, fading
   out before the first section that is only text. */
body::before{
  content:""; position:absolute; z-index:0; top:0; left:0; right:0; height:760px; pointer-events:none;
  background:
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
.logo .mark{display:block; flex:none; width:34px; height:34px}
.word{font-size:25px; font-weight:400; letter-spacing:-.025em; line-height:1; color:#fff}
.word b{font-weight:700; color:#fff}
.bar nav{margin-left:auto; display:flex; align-items:center; flex-wrap:wrap; gap:0 4px}
.bar nav a{color:var(--text-second); text-decoration:none; font-size:15px; font-weight:500;
  padding:11px 11px}
.bar nav a:hover{color:#fff}
.bar nav a[aria-current]{color:var(--green-bright)}
.bar nav a.cap{color:var(--text-primary); min-height:40px; padding:0 14px; margin-left:10px;
  font-size:14px}
/* On a narrow screen the same links sit behind one button: a disclosure, so it opens with no script. */
.menu{display:none; margin-left:auto}
.menu summary{min-height:40px; padding:0 16px; font-size:14px; list-style:none}
.menu summary::-webkit-details-marker{display:none}
.menu[open] summary{color:var(--green-bright); border-color:var(--green)}
.menu nav{position:absolute; left:0; right:0; top:100%; margin:0; display:grid; padding:0 var(--gut) 10px;
  background:var(--bg); border-bottom:1px solid var(--surface-border)}
.menu nav a{padding:14px 0; font-size:16.5px; color:var(--text-primary); border-top:1px solid var(--hairline)}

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
h1 i,h2 i{font-style:normal; color:var(--green-bright)}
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
.lbl{display:block; font-family:var(--mono); font-size:13px; font-weight:700; letter-spacing:.08em;
  text-transform:uppercase; color:var(--text-second); margin:0 0 12px}
.updated{font-family:var(--mono); color:var(--text-faint); font-size:13px; margin:14px 0 30px}
.stamp{font-family:var(--mono); color:var(--text-faint); font-size:13px; margin:64px 0 0}
.more{font-family:var(--mono); font-size:14.5px; font-weight:600; margin:22px 0 0}

/* frncaa:~/path$ █, the prompt every screen in the app wears. */
.kicker{font-family:var(--mono); font-size:16px; font-weight:700; margin:0 0 22px; white-space:nowrap;
  font-variant-ligatures:none}
.kicker b{color:var(--green-bright); font-weight:700}
.kicker .p{color:var(--text-faint)}
.kicker .seg{color:var(--text-primary)}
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
.cmd em{color:var(--text-second); font-style:normal}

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
.card.vio{border-color:rgba(255,255,255,.3); border-left:2px solid var(--text-primary)}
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
.feats h3{font-size:17.5px; margin:0 0 8px; text-transform:none}
.feats p{margin:0; font-size:15.5px; line-height:1.55; color:var(--text-second); max-width:none}
.aside{font-family:var(--mono); font-size:13.5px; color:var(--text-faint); margin:26px 0 0;
  max-width:none; font-variant-ligatures:none}
/* Who is behind the promises: a sentence under them, set as text, wider than a caption. */
.who{margin:34px 0 0; max-width:68ch; color:var(--text-second)}

/* ── a group of rows, as in the app's settings and contact screens ──────── */
.group{list-style:none; padding:0; max-width:none; background:var(--surface);
  border:1px solid var(--surface-border); margin:0}
.group > li{display:grid; grid-template-columns:minmax(0,1fr) auto; gap:4px 28px; align-items:center;
  padding:24px 26px; margin:0; border-top:1px solid var(--hairline)}
.group > li:first-child{border-top:0}
.group h3{grid-column:1; text-transform:none}
.group p{grid-column:1; margin:0; font-size:16px; color:var(--text-second); max-width:none}
.group .cap{grid-column:2; grid-row:1 / span 2; min-width:260px}
/* A changelog: the day in the margin, then what changed. */
.log{list-style:none; padding:0; margin:0; max-width:820px}
.log > li{display:grid; grid-template-columns:168px minmax(0,1fr); gap:6px 28px; margin:0; padding:22px 0;
  border-top:1px solid var(--hairline)}
.log > li:first-child{border-top:0}
.log time{font-family:var(--mono); font-size:13.5px; line-height:1.9; color:var(--text-faint)}
.log h3{margin:0 0 6px; text-transform:none}
.log p{margin:0; color:var(--text-second)}

/* Facts, as label and value: the app's info rows. */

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
pre{margin:0; padding:20px 22px; font-family:var(--mono); font-size:13px; line-height:1.6;
  color:var(--text-second); white-space:pre; font-variant-ligatures:none}
pre b{color:var(--green-bright); font-weight:600}
pre u{color:var(--text-primary); text-decoration:none}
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
/* Figures, one to a row: what it counts, then the figure. */
.nums{margin:18px 0 0; max-width:820px}
.nums div{display:grid; grid-template-columns:200px minmax(0,1fr); gap:6px 28px; padding:16px 0;
  border-top:1px solid var(--hairline)}
.nums dt{font-family:var(--mono); font-size:13.5px; line-height:1.9; color:var(--text-faint)}
.nums dd{margin:0; color:var(--text-primary)}
.online i{display:inline-block; width:7px; height:7px; border-radius:50%; margin:0 8px 1px 0;
  background:var(--green-bright); box-shadow:0 0 8px rgba(27,214,118,.9); animation:beat 2.4s ease-in-out infinite}
@keyframes beat{50%{opacity:.35}}
.hud{display:flex; flex-wrap:wrap; width:max-content; max-width:100%; margin:30px 0 0; padding:0;
  background:rgba(7,8,9,.78); border:1px solid var(--surface-border)}
.hud div{padding:11px 18px 12px; border-left:1px solid var(--hairline)}
.hud div:first-child{border-left:0}
.hud dt{font-family:var(--mono); font-size:13px; font-weight:600; color:var(--text-faint)}
.hud dd{margin:3px 0 0; font-family:var(--mono); font-size:14px; font-weight:700; color:#fff}
/* The front page carries its colour in the field, so its grid is fainter still. */
body.home::before{background:
  linear-gradient(rgba(255,255,255,.024) 1px, transparent 1px) 0 0 / 64px 64px,
  linear-gradient(90deg, rgba(255,255,255,.024) 1px, transparent 1px) 0 0 / 64px 64px}

/* What a colour means, everywhere on the site: who a key belongs to and how long it lives. */
.c-id{--c:var(--amber)} .c-pub{--c:var(--purple-light)} .c-root{--c:var(--sky)}
.c-msg,.c-enc{--c:var(--green-bright)} .c-bad{--c:var(--rose)}
.hues{display:flex; flex-wrap:wrap; gap:8px 20px; margin:0 0 18px; max-width:none; font-family:var(--mono);
  font-size:13px; color:var(--text-second)}
.hues span{display:flex; align-items:center; gap:8px}
.hues i{width:9px; height:9px; background:var(--c)}

/* ── the wire view: two phones, the server between them, and every frame of one exchange ── */
.wire{display:grid; grid-template-columns:auto minmax(0,1fr); gap:64px; align-items:center}
.trace{overflow:hidden; background:var(--screen); border:1px solid var(--surface-border); border-radius:var(--r-l);
  font-family:var(--mono); font-size:13.5px; line-height:1.5; box-shadow:0 30px 80px rgba(0,0,0,.6)}
.trace-bar,.trace-wire,.fleg{display:flex; gap:16px; margin:0; max-width:none; padding:12px 20px;
  font-size:12.5px; color:var(--text-faint); white-space:nowrap; overflow:hidden}
.trace-bar{justify-content:space-between; border-bottom:1px solid var(--hairline)}
.trace-bar b{color:var(--green-bright)} .trace-bar i{font-style:normal; color:var(--text-primary)}
.trace-wire{border-top:1px solid var(--hairline)}
.trace-wire span{flex:none}
.trace-wire code{flex:1 1 0; min-width:0; color:var(--text-second); font-size:12.5px; overflow:hidden}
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
footer nav{display:grid; grid-template-columns:1.4fr repeat(4,minmax(0,1fr)); gap:28px; margin:0 0 36px}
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
.doc .card,.doc .scroll.code{max-width:820px}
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
.card,.feats > li,.vows > li,.group,.scroll,.hud{border-radius:var(--r-m)}
.card.brk{border-radius:0}
.hud,.group{overflow:hidden}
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
  .bar{padding:14px var(--gut); flex-wrap:nowrap}
  .bar > nav{display:none}
  .menu{display:block}
  #field.on{opacity:.3}
  .note a,.more a,.aside a,.legal a,.who a,footer p a{padding:9px 0}
  .note.legal,.more,footer .legal,footer p{line-height:2.4}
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
  .log > li,.nums div{grid-template-columns:1fr; padding:18px 0}
  .group > li{grid-template-columns:1fr; padding:22px 20px}
  .group .cap{grid-column:1; grid-row:auto; justify-self:stretch; margin-top:14px; min-width:0;
    padding:0 14px; font-size:14px}
  .caps .cap{flex:1 1 100%}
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
 * The logo: the app icon's mark, with no tile behind it, and the wordmark. It
 * is the way home from every page. The mark is decorative here (hidden from a
 * screen reader): the link's label carries the name.
 */
// The mark's drawing. Written by scripts/app-icon.mjs.
const LOGO_MARK =
  '<svg class="mark" viewBox="9 9 42 42" width="34" height="34" aria-hidden="true" focusable="false"><rect x="29" y="12" width="5" height="5" fill="#0f7d49"/><rect x="37" y="14" width="5" height="5" fill="#0f7d49"/><rect x="44" y="21" width="5" height="5" fill="#0f7d49"/><rect x="46" y="29" width="5" height="5" fill="#0f7d49"/><rect x="44" y="37" width="5" height="5" fill="#0f7d49"/><rect x="37" y="44" width="5" height="5" fill="#0f7d49"/><rect x="29" y="46" width="5" height="5" fill="#0f7d49"/><rect x="21" y="44" width="5" height="5" fill="#0f7d49"/><rect x="14" y="37" width="5" height="5" fill="#0f7d49"/><rect x="12" y="29" width="5" height="5" fill="#0f7d49"/><rect x="14" y="21" width="5" height="5" fill="#0f7d49"/><rect x="21" y="14" width="5" height="5" fill="#0f7d49"/><rect x="25.5" y="25.5" width="12" height="12" fill="#0f7d49"/><rect x="27.5" y="10.5" width="5" height="5" fill="#eef0f3"/><rect x="35.5" y="12.5" width="5" height="5" fill="#eef0f3"/><rect x="42.5" y="19.5" width="5" height="5" fill="#eef0f3"/><rect x="44.5" y="27.5" width="5" height="5" fill="#eef0f3"/><rect x="42.5" y="35.5" width="5" height="5" fill="#eef0f3"/><rect x="35.5" y="42.5" width="5" height="5" fill="#eef0f3"/><rect x="27.5" y="44.5" width="5" height="5" fill="#eef0f3"/><rect x="19.5" y="42.5" width="5" height="5" fill="#eef0f3"/><rect x="12.5" y="35.5" width="5" height="5" fill="#eef0f3"/><rect x="10.5" y="27.5" width="5" height="5" fill="#eef0f3"/><rect x="12.5" y="19.5" width="5" height="5" fill="#eef0f3"/><rect x="19.5" y="12.5" width="5" height="5" fill="#eef0f3"/><rect x="24" y="24" width="12" height="12" fill="#1bd676"/></svg>';
const LOGO = `<a class="logo" href="/" aria-label="Frncaa home">${LOGO_MARK}<span class="word"><b>frncaa</b></span></a>`;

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

/* ── two languages ───────────────────────────────────────────────────────────
 * Some pages exist in French, under /fr. A pair is one page in two languages:
 * each names both in its head (hreflang), so a search engine shows a reader
 * theirs, and each links the other in its footer. A page whose path starts
 * with "fr" is French: its frame (header, footer, date line) is French too.
 *
 * ⚠️ A French page states what its English twin states. test/french.test.mjs
 * compares the tables, the questions and the figures of each pair.
 */
const TWINS = [
  ["", "fr"],
  ["security", "fr/securite"],
  ["open-source", "fr/open-source"],
  ["compare", "fr/comparer"],
  ["faq", "fr/faq"],
  ["post-quantum-messaging", "fr/messagerie-post-quantique"],
  ["messenger-without-phone-number", "fr/messagerie-sans-numero-de-telephone"],
  ["donate", "fr/don"],
];
const langOf = (path) => (path === "fr" || path.startsWith("fr/") ? "fr" : "en");
const pairOf = (path) => TWINS.find((pair) => pair.includes(path));
/** Both languages of a page, for its head. English is the one for everyone else. */
const alternates = (path) => {
  const pair = pairOf(path);
  if (!pair) return "";
  const [en, fr] = pair.map((to) => `${SITE_ORIGIN}/${to}`);
  return `<link rel="alternate" hreflang="en" href="${en}">
<link rel="alternate" hreflang="fr" href="${fr}">
<link rel="alternate" hreflang="x-default" href="${en}">
`;
};
/** The same page in the other language, or that language's front page when there is no such page. */
const otherLanguage = (path) => {
  const pair = pairOf(path);
  return langOf(path) === "fr"
    ? `<a href="/${pair ? pair[0] : ""}" hreflang="en" lang="en">english</a>`
    : `<a href="/${pair ? pair[1] : "fr"}" hreflang="fr" lang="fr">français</a>`;
};
const LANG_SLOT = "<!--lang-->";
/**
 * French punctuation: a no-break space before ; : ? ! » and after «, so a line
 * never starts or ends with one alone. Applied to what is read: tags, code and
 * data blocks are left as they are.
 */
const frenchSpaces = (html) =>
  html.replace(/(<(script|style|pre|code)\b[\s\S]*?<\/\2>|<[^>]+>)|([^<]+)/g, (_, tag, _name, words) =>
    tag ? tag : words.replace(/\s+([;:?!»])/g, "\u00a0$1").replace(/«\s+/g, "«\u00a0"),
  );

const NAV_FR = [
  ["fr/securite", "sécurité"],
  ["fr/open-source", "open source"],
  ["fr/comparer", "comparer"],
  ["fr/faq", "faq"],
  ["fr/don", "don"],
];
const LOGO_FR = LOGO.replace('href="/"', 'href="/fr"').replace("Frncaa home", "Accueil de Frncaa");

const navLinks = (path) =>
  (langOf(path) === "fr" ? NAV_FR : NAV)
    .map(([to, label]) => `<a href="/${to}"${to === path ? ' aria-current="page"' : ""}>${label}</a>`)
    .join("");

/** The header. Its links are written twice: in the row for a wide screen, behind "menu" for a narrow one. */
const bar = (path) => `<header class="bar">${langOf(path) === "fr" ? LOGO_FR : LOGO}
  <nav aria-label="main">${navLinks(path)}<a class="cap" href="${ORG_URL}">github</a></nav>
  <details class="menu"><summary class="cap">menu</summary><nav aria-label="menu">${navLinks(path)}<a href="${ORG_URL}">github</a></nav></details>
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
 * then. test/pages.lock.json records what each page said on its date, and
 * test/copy.test.mjs fails when the words move and the date does not.
 *
 * /supporters is NOT here, and must not be: it needs the database and is served
 * from the origin, so it is not this Worker's to list. /android is unlisted.
 */
const SITEMAP = [
  ["/", "2026-12-30"],
  ["/security", "2026-12-30"],
  ["/protocol", "2026-12-30"],
  ["/open-source", "2026-12-30"],
  ["/compare", "2026-12-30"],
  ["/faq", "2026-12-30"],
  ["/post-quantum-messaging", "2026-12-30"],
  ["/messenger-without-phone-number", "2026-12-30"],
  ["/signal-alternative", "2026-12-30"],
  ["/hqc", "2026-12-30"],
  ["/harvest-now-decrypt-later", "2026-12-30"],
  ["/donate", "2026-12-30"],
  ["/support", "2026-12-29"],
  ["/assurance", "2026-12-30"],
  ["/numbers", "2026-12-30"],
  ["/about", "2026-12-30"],
  ["/changelog", "2026-12-30"],
  ["/press", "2026-12-30"],
  ["/fr", "2026-12-30"],
  ["/fr/securite", "2026-12-30"],
  ["/fr/open-source", "2026-12-30"],
  ["/fr/comparer", "2026-12-30"],
  ["/fr/faq", "2026-12-30"],
  ["/fr/messagerie-post-quantique", "2026-12-30"],
  ["/fr/messagerie-sans-numero-de-telephone", "2026-12-30"],
  ["/fr/don", "2026-12-30"],
  ["/privacy", "2026-12-30"],
  ["/terms", "2026-12-30"],
  ["/eula", "2026-12-30"],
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
const MOIS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];
const longDateFr = (day) => {
  const [year, month, date] = day.split("-").map(Number);
  return `${date === 1 ? "1er" : date} ${MOIS[month - 1]} ${year}`;
};
const stamp = (day, lang = "en") =>
  lang === "fr"
    ? `<p class="stamp">page modifiée pour la dernière fois le <time datetime="${day}">${longDateFr(day)}</time></p>`
    : `<p class="stamp">this page last changed on <time datetime="${day}">${longDate(day)}</time></p>`;

const AUTHOR_ID = `${SITE_ORIGIN}/#author`;
const WEBSITE_ID = `${SITE_ORIGIN}/#website`;
const APP_ID = `${SITE_ORIGIN}/#app`;
const CODE_ID = `${SITE_ORIGIN}/#code`;

/** What the app does, in the words the home page uses; also the structured data's featureList. */
const FEATURES = [
  "end-to-end encrypted messages, one-to-one and in groups of up to 32 people",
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
  `${typed(34, "$ git clone github.com/LigneLibre/Frncaa", 0)}
${typed(62, "$ cd Frncaa &amp;&amp; nix develop", 2.2)}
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
  "What Frncaa has and what it does not: chats and groups, photos and your own server; no calls, voice notes or audit",
  `<text x="20" y="26">it has</text><text x="172" y="26">it does not</text>
<path class="rule" d="M20 36H300"/>
${mark(20, 66, true, "chats and groups")}${mark(172, 66, false, "calls")}
${mark(20, 102, true, "photos, videos")}${mark(172, 102, false, "voice notes")}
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
        "A free, open-source messenger for private conversations, one-to-one and in small groups: end-to-end " +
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
const crumbsLd = (name, url, lang = "en") =>
  ld({
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Frncaa", item: `${SITE_ORIGIN}/${lang === "fr" ? "fr" : ""}` },
      { "@type": "ListItem", position: 2, name, item: url },
    ],
  });

/**
 * The page itself, for a search engine or a language model that weighs how
 * fresh a page is: what it is called, what it says, and the day it last changed.
 */
const pageLd = (name, url, desc, day, lang = "en") =>
  ld({
    "@type": "WebPage",
    "@id": `${url}#page`,
    url,
    name,
    description: desc,
    inLanguage: lang,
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
  const lang = langOf(path);
  const fr = lang === "fr";
  const front = path === "" || path === "fr";
  const full = title.includes("Frncaa") ? title : `${title} · Frncaa`;
  const day = CHANGED.get(`/${path}`);
  const structured =
    path === ""
      ? HOME_LD
      : indexable
        ? (front ? "" : crumbsLd(title, url, lang)) + (day ? pageLd(full, url, desc, day, lang) : "") + data
        : "";
  // The legal pages already say when they were last updated, under their heading.
  const dated = day && !inner.includes(">last updated:") ? stamp(day, lang) : "";
  const html = `<!doctype html><html lang="${lang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${full}</title>
<meta name="description" content="${attr(desc)}">
<meta name="robots" content="${indexable ? "index, follow, max-image-preview:large, max-snippet:-1" : "noindex, follow"}">
${
  indexable
    ? `<link rel="canonical" href="${url}">
${alternates(path)}`
    : ""
}<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preload" href="/fonts/inter.woff2" as="font" type="font/woff2" crossorigin>
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#070809">
<meta name="apple-itunes-app" content="app-id=${APP_STORE_ID}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Frncaa">
<meta property="og:locale" content="${fr ? "fr_FR" : "en_US"}">
<meta property="og:title" content="${attr(full)}">
<meta property="og:description" content="${attr(desc)}">
<meta property="og:image" content="${OG_IMAGE_URL}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${attr(fr ? OG_IMAGE_ALT_FR : OG_IMAGE_ALT)}">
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
</head><body${front ? ' class="home"' : ""}><a class="skip" href="#main">${fr ? "aller au contenu" : "skip to the page"}</a>${bar(path)}<main class="wrap" id="main">${inner.replace("<h1>", `${kicker(path)}<h1>`)}${dated}${(fr ? FOOTER_FR : FOOTER).replace(LANG_SLOT, otherLanguage(path))}${LIVE_PAGES.has(path) ? LIVE_TAG : ""}</main></body></html>`;
  if (!fr) return html;
  const at = html.indexOf("<body");
  return html.slice(0, at) + frenchSpaces(html.slice(at));
};

const FOOTER = `<footer>
  <nav aria-label="site">
    <div>${LOGO}<p>A free, independent messenger. Post-quantum encrypted, with no phone number. Called ${FORMER_NAME} until December 2026.</p></div>
    <div><b>frncaa</b><a href="/security">security</a><a href="/compare">compare</a><a href="/faq">faq</a><a href="${DOWNLOAD_URL}">app store</a></div>
    <div><b>explained</b><a href="/post-quantum-messaging">post-quantum messaging</a><a href="/hqc">HQC</a><a href="/harvest-now-decrypt-later">harvest now, decrypt later</a><a href="/messenger-without-phone-number">no phone number</a><a href="/signal-alternative">Signal alternative</a></div>
    <div><b>the code</b><a href="${ORG_URL}">github</a><a href="/open-source">open source</a><a href="/protocol">the protocol</a><a href="/assurance">what has been checked</a></div>
    <div><b>the project</b><a href="/about">about</a><a href="/numbers">numbers</a><a href="/changelog">changelog</a><a href="/donate">donate</a><a href="${SUPPORTERS_URL}">supporters</a><a href="/press">press</a><a href="/support">support</a></div>
  </nav>
  <p class="legal"><a href="/privacy">privacy policy</a><a href="/terms">terms of service</a><a href="/eula">end-user licence agreement (EULA)</a><a href="${REPORT_PATH}">report abuse</a><a href="/legal">legal notice</a><a href="/law-enforcement">requests from authorities</a></p>
  <p>The server and the cryptographic core are open source under AGPL-3.0; the apps' source is
  published to be read and built.</p>
  <p><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> · ${LANG_SLOT}</p>
</footer>`;

/** The French pages' footer: the French pages first, then what exists in English only, marked as such. */
const FOOTER_FR = `<footer>
  <nav aria-label="site">
    <div>${LOGO_FR}<p>Une messagerie libre et indépendante. Chiffrée de bout en bout, post-quantique, sans numéro de téléphone. Elle s'appelait ${FORMER_NAME} jusqu'en décembre 2026.</p></div>
    <div><b>frncaa</b><a href="/fr/securite">sécurité</a><a href="/fr/comparer">comparer</a><a href="/fr/faq">faq</a><a href="${DOWNLOAD_URL}">app store</a></div>
    <div><b>expliqué</b><a href="/fr/messagerie-post-quantique">messagerie post-quantique</a><a href="/fr/messagerie-sans-numero-de-telephone">sans numéro de téléphone</a></div>
    <div><b>le code</b><a href="${ORG_URL}">github</a><a href="/fr/open-source">open source</a><a href="/protocol" hreflang="en">le protocole (en anglais)</a><a href="/assurance" hreflang="en">ce qui a été vérifié (en anglais)</a></div>
    <div><b>le projet</b><a href="/fr/don">faire un don</a><a href="/about" hreflang="en">à propos (en anglais)</a><a href="/changelog" hreflang="en">nouveautés (en anglais)</a><a href="/support" hreflang="en">aide (en anglais)</a></div>
  </nav>
  <p class="legal"><a href="/privacy" hreflang="en">politique de confidentialité</a><a href="/terms" hreflang="en">conditions d'utilisation</a><a href="/eula" hreflang="en">contrat de licence (EULA)</a><a href="${REPORT_PATH}" hreflang="en">signaler un abus</a><a href="/legal" hreflang="en">mentions légales</a><a href="/law-enforcement" hreflang="en">demandes des autorités</a></p>
  <p>Les pages juridiques sont en anglais. Le serveur et le cœur cryptographique sont open source
  sous AGPL-3.0 ; le code source des applications est publié pour être lu et compilé.</p>
  <p><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> · ${LANG_SLOT}</p>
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
<tr><td class="yes">✓ your groups</td>
    <td>Stored as rows naming a group's id, its admin and each member, with the invitations not
        yet answered: that is how the broker knows whom to let reach whom. A group's name is not
        there; it travels inside the encrypted messages. As with contacts, these rows <b>are</b>
        the membership, and a server compromise exposes them.</td></tr>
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
  versions — through the compiled Swift. That has found real bugs, and
  <a href="/protocol">the protocol page</a> describes some of them. But it is our own testing. <strong>No penetration test, no load test,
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
 * The "people online" line on /numbers, read from the server's
 * GET /usage/online (services/server/src/server/online.ts) at ONLINE_URL, a
 * plain binding Terraform sets. The server publishes the most people online at
 * once in the last quarter hour, changed once per quarter hour; this only
 * prints it. Without the binding, or
 * when the server is slow, down or says something odd, the page goes out
 * without the line rather than late or wrong.
 */
/**
 * The site's one script. It draws the field behind the front page's hero (WebGL: rings
 * of bits that shift like the rows of a quasi-cyclic code) and plays the trace
 * at the head of /protocol line by line. It requests nothing and stores nothing:
 * the policy lets a page reach this host only, and test/live.test.mjs reads the
 * script for anything that would request at all. Without it the page is whole: the ground stays as it is
 * and the trace is printed in full.
 */
const LIVE_TAG = '<script src="/live.js" defer></script>';
/** The pages with something for the script to move: the field on the two front pages, the replay on /protocol. */
const LIVE_PAGES = new Set(["", "fr", "protocol"]);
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
const PROMISED_DAY = "2026-12-21";
const PROMISED = longDate(PROMISED_DAY);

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
        a: `Frncaa, said “Franca” and called ${FORMER_NAME} until December 2026, is a free messaging app for private conversations, one-to-one or in small groups. Messages, photos and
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
        no investor and no advertiser behind it. <a href="/about">Who is behind Frncaa</a> says more,
        including what stands if the developer stops.`,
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
        a: `Your username and public key, who your contacts are, which groups you are in and who else is
        in them, and when and how much data moves. It does not see what you write, a group's name,
        your private keys, a phone number or an email address. The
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
        a: `It has group chats, for up to 32 people. You join one by accepting an invitation from its
        admin, and each message is encrypted separately for each member, so a group has no shared
        key to steal. There are no voice or video calls and no voice notes. If you need those today,
        another messenger is a better fit; the <a href="/compare">comparison</a> says which.`,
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
        a: `Signal has voice and video calls, years of independent review and a hybrid post-quantum
        protocol, and it needs a phone number to register. Frncaa needs only a username and lets you
        run your own server, but it is younger, much smaller and unaudited, it has no calls, and its
        groups hold 32 people at most. The <a href="/compare">comparison page</a> has the full table.`,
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
    <p class="lede">Frncaa is a free app for private conversations, one-to-one or in small groups. Messages, photos and
    videos are end-to-end encrypted, you sign up with a username and nothing else, and all of the
    code is on GitHub.</p>
    <div class="caps">
      ${FIRST_CAPS}
    </div>
    <p class="note">free, for iPhone and iPad with iOS ${APP_MIN_IOS} or later. android is coming to
    google play.</p>
    ${LEGAL_LINE}
  </div>
</section>

${block(
  "features",
  "What the app does",
  `
  <ul class="feats">
    <li><span class="tile" aria-hidden="true">&gt;_</span><h3>Messages, one-to-one or in a group</h3>
      <p>Encrypted on your device, once for each person. A group holds up to 32 people. No
      read receipts, no typing indicator.</p></li>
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
  <p class="aside">not in the app: no calls and no voice notes. no web version.
  notifications say only "new message".</p>`,
  "Frncaa is an end-to-end encrypted chat app you can use without a phone number or an email address. " +
    "It does small private conversations, and tries to do them carefully.",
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
          <li>There has been <a href="/assurance">no independent audit</a> yet.</li>
          <li>The encryption is HQC-256 alone, not a hybrid with an older algorithm.</li>
          <li>Lose your phone and the account is gone: there is no recovery.</li>
        </ul>
      </div>
      <p class="more"><a href="/security">how Frncaa protects your messages</a> ·
      <a href="/security#limits">all the limits</a> ·
      <a href="/protocol">the protocol, byte by byte</a></p>
    </div>
  </div>`,
  "Encrypted on your phone, opened on theirs, and nowhere in between.",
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
      instead. <a href="/open-source">What is in the repository, and its licences</a>.</p></li>
  </ul>
  <p class="aside">promised on ${PROMISED}.</p>
  <p class="who">Frncaa is built and run by <a href="/about">one independent developer, Martin Rougeron</a>, with no
  company, no investor and no advertiser behind it. It runs on donations, and
  <a href="/donate">the bill is published line by line</a>. If you need calls
  today, it is not the right app yet, and <a href="/compare">the comparison</a> says so.</p>`,
  "Features change. These do not, and they are written down so you can hold us to them.",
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

<section class="final" id="get">
  <h2>Get Frncaa</h2>
  <p class="lede">On the App Store today. Android is next.</p>
  ${downloadBlock()}
</section>
`,
);

/* ── /security ───────────────────────────────────────────────────────────────
 * The plain-language account of what protects a message, for someone deciding
 * whether to trust the app. The same subject for someone who wants the byte
 * layout is /protocol. The table of what the server holds and the list of
 * limits are here, once.
 */
const securityPage = shell(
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
  <a href="/protocol">The protocol, byte by byte</a>, is a page of its own.</p>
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
  "groups",
  "Group chats",
  `
  <p>A group has no key of its own. Each message is sealed once for each member, on the
  conversation you already share with that member, so a group keeps what a pair has: forward
  secrecy, post-compromise security, and nothing one member holds that opens what was sealed for
  another. A group holds up to 32 people.</p>
  <p>Only a group's admin adds or removes people, anyone can leave, and you join only by
  accepting an invitation from a contact. The server keeps the list of members to route messages, but your app believes
  a new member only when the admin's own sealed message names them. Nothing is sealed for
  someone you blocked and nothing they write is shown to you, in a group as elsewhere.</p>`,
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
  "protocol",
  "Check it yourself",
  `
  <p>Everything above describes code you can read. <a href="/protocol">The protocol</a> has
  the handshake, the ratchet and the wire format in detail, and the
  <a href="${ORG_URL}">repository</a> has the code itself. <a href="/assurance">What has been
  checked, and by whom</a> lists the machine-checked models and the testing.</p>
  <p>Found a security problem? Report it privately through a
  <a href="${ORG_URL}/security/advisories/new">GitHub security advisory</a>, or by email to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. Research done in good faith is
  welcome.</p>`,
)}
${getBand()}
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
    <a class="cap go" href="${ORG_URL}">LigneLibre/Frncaa on github</a>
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
cd ${ORG_URL.split("/").pop()}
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
    this project can receive. The <a href="/protocol">protocol write-up</a> is the place to start.</li>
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
  Frncaa. For many people it will not be: it is young and small, and it has no calls.</p>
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
    "No calls, no voice notes and no independent audit. If you need any of them, another messenger on this page is the better choice.",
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
  <td class="yes">yes, up to 32 people</td><td class="yes">yes</td><td class="yes">yes</td><td class="yes">yes</td>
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
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and it will be corrected.</p>
  <p class="more"><a href="/signal-alternative">Frncaa and Signal, one against the other</a></p>`,
)}

${block(
  "elsewhere",
  "When another messenger is the better choice",
  `
  <ul>
    <li><strong>You need calls or voice notes.</strong> Frncaa has neither. Signal and SimpleX
    have calls and are open source.</li>
    <li><strong>You need large groups.</strong> A Frncaa group holds 32 people at most.</li>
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
    there is no address book upload. <a href="/messenger-without-phone-number">What a messenger
    without a phone number changes</a>.</li>
    <li><strong>You care about “harvest now, decrypt later”.</strong> Every key exchange is
    post-quantum, from the first message.</li>
    <li><strong>You want an exit.</strong> The server is open source and the app can join one you
    run yourself.</li>
    <li><strong>You want something small and plain.</strong> Conversations with one person or a
    small group, no ads, no feed, nothing to buy.</li>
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
  is why this is called <a href="/harvest-now-decrypt-later">“harvest now, decrypt later”</a>:
  the attack starts before the computer exists.</p>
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
    <li><strong><a href="/hqc">HQC</a></strong> was selected in March 2025 as a second mechanism. It is built on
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
  <a href="/protocol">the protocol</a> is written out byte by byte.</p>`,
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

> Frncaa (said "Franca"; called hqChat until December 2026) is a free, open-source messenger for private conversations, one-to-one and in groups of up to 32 people. Messages, photos and videos are end-to-end encrypted with post-quantum HQC-256 key agreement and AES-256-GCM. An account is a username and a key pair on the device: no phone number, no email address. It is built and run by one independent developer, Martin Rougeron, and funded by donations.

## Key facts

- Platforms: iPhone and iPad (iOS ${APP_MIN_IOS} or later), free on the App Store${APP_STORE_NAME === "Frncaa" ? "" : ` as "${APP_STORE_NAME}"`}. An Android app is coming to Google Play. No web version; no released desktop app.
- Price: free. No ads, no in-app purchases, no paid tier. Donations unlock nothing.
- Sign-up: a username only. No phone number, no email address, no contact upload.
- Encryption: end-to-end. Key agreement is HQC-256 (a post-quantum key-encapsulation mechanism selected by NIST for standardisation in March 2025), messages are AES-256-GCM, with a ratchet for forward secrecy and post-compromise security.
- Also described as: a post-quantum (quantum-resistant, quantum-safe) messenger; an end-to-end encrypted (E2EE) chat app; private messaging without a phone number; an open-source secure messaging app.
- Not a hybrid: the message layer uses HQC-256 alone, with no classical algorithm beside it.
- Features: text, photos and videos, one-to-one and in groups of up to 32 people (each message is encrypted separately for each member; the server holds who is in a group, not its name); safety numbers and QR code verification; Face ID or passcode lock; block and report; an optional @helper account whose AI replies (Claude Haiku, by Anthropic) are off until the user turns them on.
- Not available: voice and video calls, voice notes, read receipts, several devices per account.
- The server can see usernames, public keys, the contact graph, who is in each group, and the timing and size of traffic. It cannot read message content.
- Open source: the server, the Rust cryptographic core and the infrastructure are AGPL-3.0. The apps' source is public under PolyForm Strict 1.0.0 (read and build; no redistribution). Self-hosting the server is supported.
- Limits: no independent security audit; no account recovery if the device is lost; first contact is trust-on-first-use unless the safety number is verified.

## Pages

- [Home](${SITE_ORIGIN}/): what Frncaa is, what the app does, and the project's three promises
- [Security](${SITE_ORIGIN}/security): how messages are protected, what the server sees, and the limits
- [The protocol](${SITE_ORIGIN}/protocol): the handshake, the ratchet and the wire format in detail
- [Open source](${SITE_ORIGIN}/open-source): the repository, the licences, building the app, running a server
- [Comparison](${SITE_ORIGIN}/compare): Frncaa beside Signal, WhatsApp, Telegram, iMessage and SimpleX
- [Post-quantum messaging](${SITE_ORIGIN}/post-quantum-messaging): what post-quantum cryptography (PQC) changes in a messenger, the algorithms, hybrid or not, and which messengers use it
- [A messenger without a phone number](${SITE_ORIGIN}/messenger-without-phone-number): why messengers ask for a number, what it gives away, and what Frncaa does instead
- [Frncaa as a Signal alternative](${SITE_ORIGIN}/signal-alternative): where Signal is ahead and where Frncaa differs
- [HQC, explained](${SITE_ORIGIN}/hqc): the code-based post-quantum KEM, its sizes, and how it differs from ML-KEM
- [Harvest now, decrypt later](${SITE_ORIGIN}/harvest-now-decrypt-later): what the attack is, what stops it, and what it does not fix
- [Questions and answers](${SITE_ORIGIN}/faq)
- [Donate](${SITE_ORIGIN}/donate): what it costs to run, and who pays
- [Privacy policy](${SITE_ORIGIN}/privacy)
- [Support](${SITE_ORIGIN}/support)
- [Assurance](${SITE_ORIGIN}/assurance): what has been checked and by whom: machine-checked models, what they found, what is open; no independent audit yet
- [Numbers](${SITE_ORIGIN}/numbers): the project's size as far as it is published, and the figures that are not published yet
- [En français](${SITE_ORIGIN}/fr): the front page, security, the comparison, the questions, post-quantum messaging, no phone number, open source and donations, in French
- [About](${SITE_ORIGIN}/about): who builds and runs Frncaa, who pays, and what stands if the developer stops
- [Changelog and roadmap](${SITE_ORIGIN}/changelog): what changed since the first release, and what comes next
- [Press](${SITE_ORIGIN}/press): the name, a description to quote, the facts, the logo and screenshots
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

/* The long version, on /protocol: the same subject as /security without the shortening. */
const PROTOCOL = `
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

/* ── /protocol ───────────────────────────────────────────────────────────────
 * The write-up for someone who wants the byte layout: a replay of the frames
 * two phones exchange, then what the protocol is built from, the handshake,
 * the ratchet and the wire format. /security is the plain-language account and
 * points here.
 */
const protocolPage = shell(
  {
    title: "The Frncaa protocol: handshake, ratchet and wire format",
    path: "protocol",
    desc:
      "The Frncaa protocol in full: HQC-256 key agreement, the three-key handshake, the ratchet " +
      "and the wire format, byte by byte, with what is unresolved.",
  },
  `<div class="doc">
  <h1>The Frncaa protocol, byte by byte</h1>
  <p class="lede">What the protocol is built from, the handshake, the ratchet and the wire
  format, including the parts that are unresolved. <a href="/security">How Frncaa protects
  your messages</a> is the same subject in plain language.</p>
  ${HUES}
</div>

${block(
  "wire",
  "What leaves your phone",
  `
  <div class="wire">
    ${shot("conversation", "A Frncaa conversation: messages marked delivered, and a notice that a photo is not downloaded until you allow it.")}
    ${WIRE_VIEW}
  </div>`,
  "On the left, what you see. On the right, every frame that crosses between the two phones to make it " +
    "happen, with the protocol's real names and sizes.",
)}
${PROTOCOL}${getBand()}
`,
);

/* ── the question pages ──────────────────────────────────────────────────────
 * Four pages, each for one question a person types into a search box. A page
 * answers its question, says where Frncaa stands on it with the limits, and
 * sends the reader on to the page that holds the detail.
 *
 * ⚠️ What these say of other products is what /compare's table says, under the
 * same date (COMPARED). HQC's sizes are the specification's, and
 * test/copy.test.mjs reads them there.
 */
const faqLd = (items) =>
  ld({
    "@type": "FAQPage",
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: plain(item.a) },
    })),
  });
const shortAnswers = (items) =>
  block("answers", "Short answers", items.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  "));
const AS_OF = `<p class="note">as we understand each product in ${COMPARED}, from what its own publisher
  says. if something here is wrong or out of date, write to
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and it will be corrected.</p>`;

const NO_NUMBER_QA = [
  {
    q: "Can I use Frncaa without a SIM card?",
    a: `Yes. Frncaa needs an internet connection and nothing from the phone network, so it works
    on Wi-Fi alone and on an iPad with no SIM.`,
  },
  {
    q: "Does Frncaa ask for an email address instead?",
    a: `No. The sign-up is a username. There is no email, no password and no profile to fill in.`,
  },
  {
    q: "Can someone find me on Frncaa with my phone number?",
    a: `No. Frncaa never learns your number and does not read your address book. A person finds you
    by typing your exact username, and you accept or refuse the request.`,
  },
];

const noNumberPage = shell(
  {
    title: "A messenger without a phone number",
    path: "messenger-without-phone-number",
    desc:
      "Why most messengers ask for a phone number, what a number gives away, how Frncaa works " +
      "with a username alone, and what you give up without one.",
    data: faqLd(NO_NUMBER_QA),
  },
  `<div class="doc">
  <h1>A messenger without a phone number</h1>
  <p class="lede">Most messaging apps ask for a phone number before anything else. Frncaa does
  not: you pick a username, and that is the whole sign-up. This page says why the others ask,
  what a number gives away, and what you give up without one.</p>

  ${block(
    "why",
    "Why messengers ask for a number",
    `
  <p>A phone number does three jobs for a messaging service. It shows that an account belongs
  to someone who holds a SIM, which slows down spam. It lets the app find the people you know
  by matching address books. And it is a way back into your account when you change phones.</p>`,
  )}

  ${block(
    "cost",
    "What a number gives away",
    `
  <ul>
    <li><strong>A link to your name.</strong> In many countries a SIM is registered to an
    identity document, so an account opened with a number points back to a person.</li>
    <li><strong>Whether you use the app.</strong> Anyone who has your number can usually check
    that you have an account.</li>
    <li><strong>Your address book.</strong> Finding friends by number means sending your
    contacts, or something computed from them, to the service.</li>
    <li><strong>A way in for someone else.</strong> Whoever takes over your number, by a SIM
    swap for instance, can try to take over the account.</li>
  </ul>`,
  )}

  ${block(
    "how",
    "How Frncaa works without one",
    `
  <p>You choose a username. Your phone makes a key pair, and that key is your identity: the
  server holds a username and a public key. There is no phone number, no email and no address
  book upload. A friend finds you by typing your exact username, there is no directory to
  browse, and nobody is added until you accept.</p>
  <p class="more"><a href="/security#identity">your identity is a key, not an account</a> ·
  <a href="/security#server">what the server sees</a></p>`,
  )}

  ${block(
    "lose",
    "What you give up",
    `
  <ul>
    <li><strong>Nobody finds you by accident.</strong> You have to tell people your username.</li>
    <li><strong>No way back in.</strong> The key lives on your phone only. If you lose the
    phone, the account is gone: there is no recovery.</li>
    <li><strong>A smaller network.</strong> A messenger is useful where your people are, and
    most of them are on an app that asked for their number.</li>
  </ul>`,
  )}

  ${block(
    "others",
    "What other messengers ask for",
    `
  <p>Signal, WhatsApp and Telegram ask for a phone number. iMessage asks for an Apple Account.
  SimpleX asks for nothing. Frncaa asks for a username.</p>
  ${AS_OF}
  <p class="more"><a href="/compare">Frncaa beside the messengers people already use</a></p>`,
  )}

  ${shortAnswers(NO_NUMBER_QA)}
</div>${getBand()}
`,
);

const SIGNAL_QA = [
  {
    q: "Is Frncaa safer than Signal?",
    a: `Nobody can say that. Signal's protocol is the most studied in the field, and Frncaa has had
    no independent audit. Frncaa asks for less about you at sign-up; that is a different thing
    from being safer.`,
  },
  {
    q: "Can Frncaa and Signal users write to each other?",
    a: `No. They are separate networks. To talk on Frncaa, both people need Frncaa.`,
  },
  {
    q: "Is Frncaa free, like Signal?",
    a: `Yes. Every feature is free, with no ads and nothing to buy. Like Signal, it is paid for by
    donations.`,
  },
];

const signalPage = shell(
  {
    title: "A Signal alternative with no phone number",
    path: "signal-alternative",
    desc:
      "Signal is the messenger most people should use. Where Frncaa differs: no phone number, a " +
      "server you can run, post-quantum keys. And where Signal is ahead.",
    data: faqLd(SIGNAL_QA),
  },
  `<div class="doc">
  <h1>Frncaa as a Signal alternative</h1>
  <p class="lede">Signal is the messenger most people should use, and this page does not
  pretend otherwise. Frncaa is an alternative for someone who wants one of a few specific
  things Signal does not offer. Here is where each one is ahead.</p>

  ${block(
    "signal",
    "Where Signal is ahead",
    `
  <ul>
    <li><strong>It has been examined.</strong> Signal has had independent audits and years of
    academic study. Frncaa has had no independent audit.</li>
    <li><strong>It does more.</strong> Voice and video calls, and apps for phones and desktops.
    Frncaa has text, photos and videos, with one person or a group of up to 32, on iPhone and
    iPad.</li>
    <li><strong>Its post-quantum design is a hybrid.</strong> Signal pairs a post-quantum
    algorithm with a classical one, so both would have to fail. Frncaa relies on HQC-256
    alone, which is a deliberate bet and a real risk.</li>
    <li><strong>Your people are there.</strong> Signal's network is large and Frncaa's is
    small.</li>
    <li><strong>A foundation runs it.</strong> Frncaa is run by one independent developer.</li>
  </ul>`,
  )}

  ${block(
    "frncaa",
    "Where Frncaa differs",
    `
  <ul>
    <li><strong>No phone number.</strong> Signal asks for one to sign up. Frncaa asks for a
    username, and never sees a number or an address book.
    <a href="/messenger-without-phone-number">What that changes</a>.</li>
    <li><strong>A server you can run.</strong> Frncaa's server is open source and the app can
    join one you run yourself. Signal's code is open source too, and its app talks to Signal's
    own servers.</li>
    <li><strong>Post-quantum alone.</strong> Every key agreement is HQC-256, with no classical
    exchange beside it. <a href="/hqc">What HQC is</a>.</li>
  </ul>
  ${AS_OF}`,
  )}

  ${block(
    "pick",
    "Which one to pick",
    `
  <p>If you want the safest choice most people can make today, pick Signal. If giving a phone
  number is the thing you will not do, or you want a server of your own, Frncaa may suit you,
  with its limits in view.</p>
  <p class="more"><a href="/compare">the full comparison, with four other messengers</a> ·
  <a href="/security#limits">Frncaa's limits</a></p>`,
  )}

  ${shortAnswers(SIGNAL_QA)}
</div>${getBand()}
`,
);

const HQC_QA = [
  {
    q: "What does HQC stand for?",
    a: `Hamming Quasi-Cyclic. Hamming is the measure of how many positions two strings of bits
    differ in, and quasi-cyclic describes the structure of the codes it uses, which keeps the
    keys from being far larger still.`,
  },
  {
    q: "Is HQC approved by NIST?",
    a: `NIST selected HQC for standardisation in March 2025, as a second key-encapsulation
    mechanism beside ML-KEM. Selection is a judgement by reviewers, not a proof: no algorithm of
    this kind has one.`,
  },
  {
    q: "Is HQC slower or heavier than ML-KEM?",
    a: `Heavier. An HQC-256 public key is 7,237 bytes and a ciphertext is 14,421 bytes, several
    times the size of ML-KEM's. That cost is paid when keys are agreed, not on every message.`,
  },
];

const hqcPage = shell(
  {
    title: "HQC explained: the code-based post-quantum KEM",
    path: "hqc",
    desc:
      "What HQC (Hamming Quasi-Cyclic) is, how a code-based key-encapsulation mechanism works, " +
      "its key sizes, how it differs from ML-KEM, and how Frncaa uses it.",
    data: faqLd(HQC_QA),
  },
  `<div class="doc">
  <h1>HQC, explained</h1>
  <p class="lede">HQC is a post-quantum way for two devices to agree on a secret key. NIST
  selected it for standardisation in March 2025, and it is the only key agreement Frncaa uses.
  This page says what it is, what it costs, and where its limits are.</p>

  ${block(
    "what",
    "What HQC is",
    `
  <p>HQC stands for Hamming Quasi-Cyclic. It is a key-encapsulation mechanism, or KEM: one side
  publishes a public key, the other uses it to wrap a fresh secret, and only the holder of the
  private key can unwrap it. Anyone may watch the exchange.</p>
  <p>It is code-based. Its security rests on how hard it is to correct errors in a code whose
  structure you do not know: the sender adds errors on purpose, and only the private key
  describes a code that can remove them. That problem has been studied since the 1970s, and no
  quantum algorithm is known that solves it quickly.</p>
  <p class="more"><a href="/protocol#hqc">HQC-256 in three pictures</a></p>`,
  )}

  ${block(
    "cost",
    "What it costs",
    `
  <p>Size. With HQC-256, the strongest parameter set, a public key is 7,237 bytes and a
  ciphertext is 14,421 bytes. In Frncaa that makes the first message of a conversation about
  58 kB and a message that renews the keys about 22 kB. An ordinary message is 390 bytes,
  because the keys are already agreed.</p>`,
  )}

  ${block(
    "mlkem",
    "HQC and ML-KEM",
    `
  <p>ML-KEM, once called Kyber, is the post-quantum KEM most systems use. It is built on
  lattices, and its keys are several times smaller. HQC is built on error-correcting codes. The
  point of having both is that they do not share a foundation: a discovery against lattices
  would leave codes standing, and the other way round.</p>
  <p class="more"><a href="/post-quantum-messaging#algorithms">the algorithms, side by side</a></p>`,
  )}

  ${block(
    "frncaa",
    "How Frncaa uses it",
    `
  <p>Every key agreement in a Frncaa conversation is an HQC-256 encapsulation: the first
  contact, the handshake, and each turn of the ratchet. The code is the reference
  implementation, pinned to one upstream commit.</p>
  <p>It is not a hybrid. Most post-quantum messengers pair their new algorithm with a classical
  one, so that both would have to fail. Frncaa relies on HQC-256 alone, which is a deliberate
  bet and a real risk, and there has been no independent audit.</p>
  <p class="more"><a href="/protocol">the protocol, byte by byte</a> ·
  <a href="/assurance">what has been checked, and by whom</a></p>`,
  )}

  ${shortAnswers(HQC_QA)}
</div>${getBand()}
`,
);

const HARVEST_QA = [
  {
    q: "Is harvest now, decrypt later really happening?",
    a: `It cannot be seen from outside: copying traffic leaves no trace. Storage is cheap, and
    standards bodies give this attack as the reason to change key exchanges before a quantum
    computer exists.`,
  },
  {
    q: "Does forward secrecy protect against it?",
    a: `Not when the key exchange is classical. Forward secrecy protects past messages from a key
    stolen later. An attacker who recorded the exchange itself and can break its mathematics
    recomputes the keys.`,
  },
  {
    q: "Does AES have to be replaced too?",
    a: `No. Against a symmetric cipher a quantum computer gains far less, which is why AES-256
    stays in post-quantum designs.`,
  },
];

const harvestPage = shell(
  {
    title: "Harvest now, decrypt later, explained",
    path: "harvest-now-decrypt-later",
    desc:
      "Harvest now, decrypt later: encrypted traffic is copied today and opened when a quantum " +
      "computer exists. Who should care, what stops it, and what does not.",
    data: faqLd(HARVEST_QA),
  },
  `<div class="doc">
  <h1>Harvest now, decrypt later</h1>
  <p class="lede">Encrypted traffic can be copied today and kept. If the key exchange that
  protects it can be broken one day, whoever holds the copy opens it then. The attack starts
  before the computer that finishes it exists.</p>

  ${block(
    "how",
    "How it works",
    `
  <p>Almost every secure connection begins with a key exchange built on elliptic curves or RSA.
  A large quantum computer would solve the problems those rest on. Nobody has shown one in
  public, and nobody can say when one will exist.</p>
  <p>The attacker does not need it today. Recording is enough: the exchange and everything
  encrypted after it sit in storage until the mathematics gives way.</p>`,
  )}

  ${block(
    "who",
    "Who should care",
    `
  <p>The question is how long what you write must stay private. A message about dinner does not
  need to outlive the decade. A source's name, a medical history, a legal strategy or the
  details of someone's identity may.</p>`,
  )}

  ${block(
    "stops",
    "What stops it",
    `
  <p>A key exchange that a quantum computer does not shorten, used from the first message. That
  is post-quantum key agreement. In Frncaa every key agreement is HQC-256, so a recording of
  today's traffic holds nothing a quantum computer is known to open.</p>
  <p class="more"><a href="/hqc">what HQC is</a> ·
  <a href="/post-quantum-messaging">post-quantum messaging, explained</a></p>`,
  )}

  ${block(
    "limits",
    "What it does not fix",
    `
  <ul>
    <li><strong>What was already recorded.</strong> Changing today protects what you send from
    today. It does nothing for what was recorded before.</li>
    <li><strong>Metadata.</strong> Who talks to whom, and when, is not hidden by any key
    exchange. <a href="/security#server">What Frncaa's server sees</a>.</li>
    <li><strong>The phone.</strong> Someone who holds your unlocked device reads what is on
    it.</li>
    <li><strong>An unproven algorithm.</strong> Post-quantum algorithms are newer than the ones
    they replace. Frncaa relies on HQC-256 alone and has had no independent audit.</li>
  </ul>`,
  )}

  ${shortAnswers(HARVEST_QA)}
</div>${getBand()}
`,
);

/* ── /assurance ──────────────────────────────────────────────────────────────
 * What has been checked, and by whom. Nobody outside the project has audited
 * it, so this page is the list of what stands in for that: the machine-checked
 * models in formal/, what they found, what they do not cover, and the testing.
 *
 * ⚠️ Every row restates formal/README.md. A row that says "proved" must be one
 * that file marks as proved; the counts are the files in formal/<tool>/expected
 * and test/copy.test.mjs holds them to the repository. No price is given for an
 * audit: nobody has quoted one.
 */
const FORMAL_URL = `${ORG_URL}/blob/main/formal/README.md`;
const PROVERIF_MODELS = 11;
const CRYPTOVERIF_MODELS = 14;

const PROVED_TABLE = scroll(`<table>
<thead><tr><th>part of the protocol</th><th>what the model proves</th></tr></thead>
<tbody>
<tr><td>Signing in</td><td>Only the holder of an identity key can sign in as it.</td></tr>
<tr><td>First contact</td><td>With a verified key, the first secret is known to the two phones alone, and it stays closed if keys leak later, once the week's key has been deleted.</td></tr>
<tr><td>The handshake</td><td>Each side knows it is talking to the key it expected, and the two agree on what was exchanged.</td></tr>
<tr><td>The ratchet</td><td>Earlier messages stay closed after a key is stolen, and the conversation recovers at the next exchange. Proved for three steps.</td></tr>
<tr><td>Photos and videos</td><td>A file opens to one content only, whoever stores it. A leaked pointer reveals its file and cannot change it.</td></tr>
<tr><td>Group chats</td><td>No member writes as another, no message crosses groups, and a dishonest member adds nobody.</td></tr>
<tr><td>What is stored on the phone</td><td>A copy of the disk does not open messages while the device's protected storage is intact.</td></tr>
<tr><td>Sessions and topics</td><td>A stranger cannot read or write a conversation's topic, and nobody on the network can open a session as you.</td></tr>
</tbody></table>`);

const assurancePage = shell(
  {
    title: "What has been checked in Frncaa, and by whom",
    path: "assurance",
    desc:
      "No independent party has audited Frncaa. What has been checked instead: machine-checked " +
      "models of the protocol, what they found, what is open, and the tests.",
  },
  `<div class="doc">
  <h1>What has been checked, and by whom</h1>
  <p class="lede">No independent party has audited Frncaa. This page lists what stands in for
  that today, so you can weigh it: models of the protocol that a machine checks, what those
  models found, what they leave open, and the testing. All of it is in the repository, and you
  can run it.</p>

  ${block(
    "models",
    "Machine-checked models of the protocol",
    `
  <p>The protocol is written a second time, as models that a prover checks against an attacker
  who controls the server and the network. The repository holds ${PROVERIF_MODELS} ProVerif models,
  which reason about the protocol's logic, and ${CRYPTOVERIF_MODELS} CryptoVerif models, which bound an
  attacker's chances under stated assumptions about HQC and the key derivation. Each has its
  expected result beside it, and a workflow fails when a result moves.</p>
  ${PROVED_TABLE}
  <p>These are proofs with limits. A model idealises the cryptography, and a proof about a
  model is not a proof about the code: the review that ties each model to the code it describes
  is not finished.</p>
  <p class="more"><a href="${FORMAL_URL}">the map of proofs: every part, every attacker</a></p>`,
  )}

  ${block(
    "found",
    "What the models found",
    `
  <p>A model that finds nothing has usually not been asked enough. These attacks were found by
  the models, and are documented instead of hidden:</p>
  <ul>
    <li><strong>First contact trusts the server once.</strong> Until you compare a safety
    number, a server could hand out a key of its own at the first contact. This is why the app
    asks you to <a href="/security#identity">verify a contact</a>.</li>
    <li><strong>The transport's first message.</strong> The first message of the connection to
    the server can be replayed and has no forward secrecy. It carries no chat content: messages
    are sealed end to end before they reach it.</li>
    <li><strong>A dishonest TLS edge.</strong> The provider that terminates TLS in front of the
    server could open a session as you. It would see what the server sees, and it holds no key
    that opens a message.</li>
  </ul>`,
  )}

  ${block(
    "open",
    "What is still open",
    `
  <ul>
    <li>The ratchet is proved for three steps. The proof for any number of steps is in
    progress.</li>
    <li>Proofs that the byte parsers cannot crash and read one message one way are in
    progress.</li>
    <li>The review that ties each model to the code is in progress.</li>
    <li>Nothing here covers who talks to whom, message sizes or timing: the
    <a href="/security#server">server sees those</a>, and no claim is made.</li>
    <li>Nothing here covers a phone that someone holds unlocked.</li>
  </ul>`,
  )}

  ${block(
    "testing",
    "Testing",
    `
  <p>Every change runs the test suites of the core, the server and the apps before it can be
  merged. The two parsers that read the network before anything is authenticated are fuzzed
  against each other, and one command runs a whole conversation, with real HQC and the real
  ratchet, through the compiled app code. The project also assesses itself against OWASP ASVS
  and MASVS.</p>
  <p>That is the project testing itself. <strong>No penetration test and no external review
  have been done.</strong></p>`,
  )}

  ${block(
    "audit",
    "An independent audit",
    `
  <p>An audit by people outside the project is the goal, and none has been commissioned yet: it
  depends on funding. Two documents are ready for whoever does it: the
  <a href="${ORG_URL}/blob/main/docs/pentest-scope.md">scope for a tester</a>, which lists every
  reachable surface, and the <a href="${ORG_URL}/blob/main/SECURITY.md">security policy</a>,
  which says what counts as a finding.</p>
  <p>Found a problem? Report it privately through a
  <a href="${ORG_URL}/security/advisories/new">GitHub security advisory</a>. Research done in
  good faith is welcome, and there is no bounty.</p>
  <p class="more"><a href="/security#limits">the limits you should know</a> ·
  <a href="/protocol">the protocol, byte by byte</a> · <a href="/donate">what donations pay for</a></p>`,
  )}
</div>${getBand()}
`,
);

/* ── /about, /changelog, /press ──────────────────────────────────────────────
 * The project's own pages: who runs it and what stands if that person stops,
 * what changed and what comes next, and what someone writing about it needs.
 *
 * ⚠️ Every line here is a claim about a person or a date. The about page says
 * only what the legal notice, the licences and the code already say. The
 * changelog's entries are the releases on GitHub and the App Store. The
 * roadmap carries no date: a date there is a promise.
 */
const FIRST_RELEASE = "2026-09-16";

const aboutPage = shell(
  {
    title: "Who is behind Frncaa",
    path: "about",
    desc:
      "Frncaa is built and run by one person, Martin Rougeron, in France. Who that is, who pays, " +
      "and what stands if the developer stops.",
  },
  `<div class="doc">
  <h1>Who is behind Frncaa</h1>
  <p class="lede">Frncaa is built and run by one person, ${PUBLISHER}, an independent developer
  in France. There is no company, no investor and no advertiser behind it.</p>

  ${block(
    "who",
    "The developer",
    `
  <p>${PUBLISHER} writes the code, runs the servers, answers support and reads the abuse
  reports. The app is published on the App Store under that name, which is also the publisher
  named in the <a href="/legal">legal notice</a>. The work is public
  <a href="${AUTHOR_URL}">on GitHub</a>.</p>
  <p>Frncaa started as a question: can a whole messenger, from the key exchange up to the apps,
  be built on post-quantum cryptography alone and be published for anyone to check? The first
  version reached the App Store on ${longDate(FIRST_RELEASE)}. <a href="/changelog">What has
  changed since</a> is written down.</p>`,
  )}

  ${block(
    "stops",
    "If the developer stops",
    `
  <p>Today Frncaa depends on one person. That is a risk, and it is better said than hidden.
  This is what does not depend on that person:</p>
  <ul>
    <li><strong>The server and the cryptographic core are open source</strong> under AGPL-3.0.
    Anyone can run a server, and a licence already granted on published code cannot be taken
    back.</li>
    <li><strong>The app can join another server</strong> from a setting, with no rebuild.</li>
    <li><strong>The apps' source is published</strong>, so the app can be read and built from
    <a href="${ORG_URL}">the repository</a>. Its licence does not allow redistributing it.</li>
    <li><strong>The server holds no key</strong>, so nothing it stores can be read by whoever
    runs it.</li>
  </ul>
  <p>And this is what would be lost: the hosted service, and the accounts and contact lists on
  it. A server run by someone else is a separate network.</p>
  <p class="more"><a href="/open-source">how to run your own server</a></p>`,
  )}

  ${block(
    "money",
    "Who pays",
    `
  <p>The servers cost ${COSTS_TOTAL}. Donations pay for them, and the developer pays what
  donations do not cover. A donation unlocks nothing: every feature is free for everyone.</p>
  <p class="more"><a href="/donate">the bill, line by line</a> ·
  <a href="${SUPPORTERS_URL}">the people who chose to be named</a></p>`,
  )}

  ${block(
    "contact",
    "Contact",
    `
  <p>By email at <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. A security problem is
  better reported privately through a
  <a href="${ORG_URL}/security/advisories/new">GitHub security advisory</a>.</p>`,
  )}
</div>${getBand()}
`,
);

/**
 * What changed, newest first: [day, title, what it was]. The days are those of
 * the releases on GitHub and of the App Store's record.
 */
const CHANGES = [
  [
    V4_DAY,
    "Group chats",
    "Version 4.0.0. Groups of up to 32 people: you join by accepting the admin's invitation, and each message is encrypted separately for each member. The App Store listing now carries the name Frncaa.",
  ],
  [
    "2026-12-30",
    "The site moves to frncaa.com",
    "hqchat.app forwards to it. The apps still talk to the server at hqchat.app.",
  ],
  [
    "2026-12-29",
    `${FORMER_NAME} becomes Frncaa`,
    "A new name, said “Franca”, and a new icon. The App Store listing keeps the former name until the next version.",
  ],
  [
    "2026-12-22",
    "Photos and videos",
    "Version 3.10.6. Photos and videos are end-to-end encrypted like messages. Nothing a contact sends is downloaded until you allow it for that contact, and a check on your device blurs what it rates sensitive.",
  ],
  [
    PROMISED_DAY,
    "Three promises, written down",
    'Frncaa stays free, asks for no phone number or email and carries no tracking, and its code stays public. They are <a href="/#promises">on the home page</a>, dated.',
  ],
  [
    "2026-12-15",
    "A first Android build for testers",
    `A preview for a few people, ahead of Google Play. It talks to the same server as the iPhone app.`,
  ],
  ["2026-12-10", "Version 3.2", "A stable release with all the basic features, and the base for the Android app."],
  [
    "2026-10-25",
    "One cryptographic core, in Rust",
    "The encryption moves into a single Rust core that every platform shares, so the iPhone and Android apps run the same code.",
  ],
  ["2026-10-19", "Version 3.0.1", "A fix for notifications."],
  [
    FIRST_RELEASE,
    "First release on the App Store",
    `The app is published under the name ${FORMER_NAME}, for iPhone and iPad.`,
  ],
];

const changelogPage = shell(
  {
    title: "Frncaa changelog and roadmap",
    path: "changelog",
    desc:
      "What changed in Frncaa since its first release, version by version, and what comes next: " +
      "Android, desktop apps and an independent audit.",
  },
  `<div class="doc">
  <h1>What changed, and what is next</h1>
  <p class="lede">The releases since the first, newest first, and before them what is being
  worked on. The roadmap carries no dates: a date here would be a promise, and the three
  promises are <a href="/#promises">on the home page</a>.</p>

  ${block(
    "next",
    "What is next",
    `
  <ul class="group road">
    <li><h3>Built, waiting for release</h3>
      <p><strong>Android</strong>, on Google Play.</p></li>
    <li><h3>After that</h3>
      <p><strong>Windows and Linux</strong> apps, then a released Mac app. An <strong>independent
      security audit</strong> of the protocol and the code: none has been commissioned yet, and
      it depends on funding.</p></li>
    <li><h3>Not planned</h3>
      <p>No advertising, no paid tier, no in-app purchases, and no signing up with a phone
      number or an email address.</p></li>
  </ul>`,
  )}

  ${block(
    "changed",
    "What changed",
    `
  <ol class="log">
  ${CHANGES.map(
    ([day, title, what]) =>
      `<li><time datetime="${day}">${longDate(day)}</time><div><h3>${title}</h3><p>${what}</p></div></li>`,
  ).join("\n  ")}
  </ol>
  <p class="more"><a href="${ORG_URL}/releases">the releases on GitHub</a> ·
  <a href="${ORG_URL}/commits/main">every change, commit by commit</a></p>`,
  )}
</div>${getBand()}
`,
);

const pressPage = shell(
  {
    title: "Frncaa for the press",
    path: "press",
    desc:
      "Frncaa in one sentence and one paragraph, the facts, how to say the name, the logo and " +
      "screenshots to use, and who to write to.",
  },
  `<div class="doc">
  <h1>Frncaa for the press</h1>
  <p class="lede">What someone writing about Frncaa needs: the name, a description to quote, the
  facts, files to use, and an address.</p>

  ${block(
    "name",
    "The name",
    `
  <p>Frncaa, said “Franca”. In a sentence it takes a capital F; the logo sets it in lower
  case. The app was called ${FORMER_NAME} until December 2026${
    APP_STORE_NAME === "Frncaa" ? "" : `, and the App Store listing carries that name until the next version`
  }.</p>`,
  )}

  ${block(
    "words",
    "In one sentence, and in one paragraph",
    `
  <p>Frncaa is a free, open-source messenger with post-quantum end-to-end encryption and no
  phone number.</p>
  <p>Frncaa is a free messaging app for private conversations. Messages, photos and videos are
  end-to-end encrypted with HQC-256, a post-quantum algorithm NIST selected for standardisation,
  and AES-256-GCM. You sign up with a username and nothing else: no phone number, no email, no
  address book. The server and the cryptographic core are open source under AGPL-3.0, and the
  apps' source is published. It is built and run by one independent developer in France and
  paid for by donations.</p>`,
  )}

  ${block(
    "facts",
    "Facts",
    `
  <ul>
    <li><strong>First release:</strong> ${longDate(FIRST_RELEASE)}, on the App Store.</li>
    <li><strong>Runs on:</strong> iPhone and iPad, with iOS ${APP_MIN_IOS} or later. Android is
    coming to Google Play.</li>
    <li><strong>Price:</strong> free, with no ads, no purchases and no paid tier.</li>
    <li><strong>Encryption:</strong> end to end, HQC-256 for key agreement and AES-256-GCM for
    messages. It is HQC-256 alone, not a hybrid with an older algorithm.</li>
    <li><strong>Audit:</strong> there has been no independent security audit yet.</li>
    <li><strong>Made by:</strong> ${PUBLISHER}, an individual, in France.
    <a href="/about">Who is behind Frncaa</a>.</li>
    <li><strong>Code:</strong> <a href="${ORG_URL}">${ORG_URL.replace("https://", "")}</a>.</li>
  </ul>
  <p class="more"><a href="/security">how it protects messages, and its limits</a> ·
  <a href="/compare">Frncaa beside other messengers</a> ·
  <a href="/changelog">what changed, and what is next</a></p>`,
  )}

  ${block(
    "files",
    "Logo and screens",
    `
  <p>These may be used to write about Frncaa. Please keep the mark's colours and proportions.</p>
  <ul>
    <li><a href="/favicon.svg">the mark</a>, as an SVG with no background</li>
    <li><a href="/apple-touch-icon.png">the app icon</a>, on its tile, 180 px</li>
    <li><a href="/og.png">the card</a>, 1200 by 630 px</li>
    <li>screens of the app: <a href="/shots/chats.webp">the list of chats</a>,
    <a href="/shots/conversation.webp">a conversation</a>,
    <a href="/shots/contact.webp">a contact's screen</a></li>
  </ul>`,
  )}

  ${block(
    "contact",
    "Contact",
    `
  <p><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>`,
  )}
</div>
`,
);

/* ── /numbers ────────────────────────────────────────────────────────────────
 * The project's size, as far as it is published: the figures there are, and
 * the ones a reader would ask for that are not published yet. The "people
 * online" line is here, beside figures that give it context.
 *
 * ⚠️ A figure on this page is either a constant this file already holds or the
 * server's count. Nothing is estimated.
 */
const numbersPage = shell(
  {
    title: "Frncaa in numbers",
    path: "numbers",
    desc:
      "The size of Frncaa, as far as it is published: people online, the first release, the " +
      "monthly bill, the proofs, and the figures that are not published yet.",
  },
  `<div class="doc">
  <h1>Frncaa in numbers</h1>
  <p class="lede">Frncaa is small, and this page shows how small. These are the figures there
  are today, and below them the ones that are not published yet.</p>

  ${block(
    "figures",
    "The figures there are",
    `
  ${ONLINE_SLOT}
  <dl class="nums">
    <div><dt>first release</dt><dd>${longDate(FIRST_RELEASE)}, on the App Store</dd></div>
    <div><dt>released for</dt><dd>iPhone and iPad. Android is built and waiting for Google Play.</dd></div>
    <div><dt>people working on it</dt><dd>One. <a href="/about">Who is behind Frncaa</a>.</dd></div>
    <div><dt>cost of the servers</dt><dd>${COSTS_TOTAL[0].toUpperCase()}${COSTS_TOTAL.slice(1)}. <a href="/donate">The bill, line by line</a>.</dd></div>
    <div><dt>proofs</dt><dd>${PROVERIF_MODELS + CRYPTOVERIF_MODELS} machine-checked models of the protocol. <a href="/assurance">What they prove</a>.</dd></div>
    <div><dt>audits</dt><dd>No independent audit yet.</dd></div>
    <div><dt>revenue</dt><dd>None. No ads, nothing sold, no paid tier.</dd></div>
  </dl>
  <p class="note">when a count of people online shows above, it is the most accounts connected at
  once during the last quarter hour, as the server counted them. it is a number and nothing
  else: who is online is not published.</p>`,
  )}

  ${block(
    "missing",
    "Not published yet",
    `
  <p>Three figures a careful reader would ask for are not on this page: the number of
  accounts, the donations received, and the server's uptime. They exist, and nothing publishes
  them yet. Until they are here, do not take their absence for a large number.</p>
  <p class="more"><a href="/changelog">what changed, and what is next</a> ·
  <a href="${SUPPORTERS_URL}">the people who chose to be named</a></p>`,
  )}
</div>
`,
);

/* ── the French pages ────────────────────────────────────────────────────────
 * Eight pages in French, each the twin of an English page (TWINS). They state
 * what the English pages state, in the same order, so a change to one is a
 * change to both; test/french.test.mjs compares the tables, the questions and
 * the figures of each pair.
 *
 * ⚠️ The app itself is in English. These pages say so where a reader decides
 * to install, and they quote the app's own labels in English.
 * ⚠️ A link to a page that exists only in English carries hreflang="en" and
 * says "(en anglais)" in view.
 */
const COMPARED_FR = "décembre 2026";
const COSTS_TOTAL_FR = `environ ${COSTS_SUM} $ par mois`;

/**
 * A figure in French: `label` is what a screen reader is told, and `words`
 * gives the French for each English label drawn in it.
 */
const figFr = (svg, label, words = {}) =>
  svg
    .replace(/aria-label="[^"]*"/, `aria-label="${label}"`)
    .replace(/>([^<>]+)<\/text>/g, (_, drawn) => `>${words[drawn] ?? drawn}</text>`);
const FIG_RELAY_FR = figFr(
  FIG_RELAY,
  "Un message scellé va de votre téléphone au sien en passant par le serveur ; seuls les téléphones ont une clé",
  {
    you: "vous",
    server: "serveur",
    them: "eux",
    key: "clé",
    "no key": "pas de clé",
    "it passes on what it cannot open": "il transmet sans pouvoir ouvrir",
  },
);
const FIG_HARVEST_FR = figFr(
  FIG_HARVEST,
  "Un trafic enregistré aujourd'hui et attaqué plus tard : un échange de clés classique s'ouvre, HQC-256 est conçu pour rester fermé",
  {
    "recorded today": "enregistré",
    "a quantum computer, later": "un ordinateur quantique",
    "classical exchange": "échange classique",
    opened: "ouvert",
    "built to stay closed": "reste fermé",
  },
);
const FIG_TURNS_FR = figFr(FIG_TURNS, "Des clés remplacées à chaque tour de la conversation", {
  you: "vous",
  them: "eux",
});
const FIG_SIGNUP_FR = figFr(
  FIG_SIGNUP,
  "Ce que chaque messagerie demande à l'inscription ; Frncaa demande un nom d'utilisateur",
  {
    "a username": "un nom d'utilisateur",
    nothing: "rien",
    "an Apple Account": "un compte Apple",
    "a phone number": "un numéro de téléphone",
  },
);
const FIG_PQ_FR = figFr(
  FIG_PQ,
  "L'échange de clés post-quantique dans chaque messagerie ; Frncaa utilise HQC-256 seul",
  { "HQC-256 alone": "HQC-256 seul", hybrid: "hybride", "not announced": "non annoncé", no: "non" },
);
const FIG_HAS_FR = figFr(
  FIG_HAS,
  "Ce que Frncaa a et n'a pas : discussions et groupes, photos et votre propre serveur ; ni appels, ni messages vocaux, ni audit",
  {
    "it has": "il a",
    "it does not": "il n'a pas",
    "chats and groups": "messages, groupes",
    "voice notes": "messages vocaux",
    "photos, videos": "photos, vidéos",
    calls: "appels",
    "your own server": "votre serveur",
    "an outside audit": "un audit externe",
  },
);
const FIG_REPO_FR = figFr(
  FIG_REPO,
  "Les dossiers du dépôt, colorés par licence : six sous AGPL-3.0, les deux dossiers d'applications sous PolyForm Strict",
  {
    "AGPL-3.0: open source": "AGPL-3.0 : open source",
    "PolyForm Strict: read and build": "PolyForm Strict : lire et compiler",
  },
);
const FIG_CORE_FR = figFr(
  FIG_CORE,
  "Un seul cœur Rust alimente l'application iPhone, l'application Android et le serveur",
  {
    server: "serveur",
  },
);
const FIG_BUILD_FR = figFr(
  FIG_BUILD,
  "Un terminal : cloner le dépôt, entrer dans l'environnement fixé, lancer la compilation et ses tests",
  {
    "builds, suites, UI tests: passed": "compilations, tests : réussis",
    "then run the app you built": "puis lancez votre version",
  },
);

const LEGAL_LINE_FR = `<p class="note legal">avant d'installer (pages en anglais) : le <a href="/eula" hreflang="en">contrat de licence (EULA)</a>, la <a href="/privacy" hreflang="en">politique de confidentialité</a>, et comment <a href="${REPORT_PATH}" hreflang="en">signaler un abus</a>.</p>`;

const FIRST_CAPS_FR = `<a class="cap go" href="/download?lang=fr" rel="nofollow" aria-label="télécharger Frncaa pour cet appareil">${OS_SLOT}télécharger</a>
      <a class="cap" href="${ORG_URL}">${brand("github")}code source</a>`;

const HUD_FR = `<dl class="hud">
      <div><dt>échange de clés</dt><dd>HQC-256</dd></div>
      <div><dt>messages</dt><dd>AES-256-GCM</dd></div>
      <div><dt>inscription</dt><dd>un nom d'utilisateur</dd></div>
      <div><dt>prix</dt><dd>gratuit</dd></div>
    </dl>`;

const downloadBlockFr = () => `<ul class="group get">
  <li><h3>iPhone et iPad</h3><p>Gratuite sur l'App Store, pour iOS ${APP_MIN_IOS} ou plus récent. Toutes les fonctions y sont et
    il n'y a rien à acheter dedans. L'application est en anglais.</p>
    <a class="cap go" href="${DOWNLOAD_URL}">obtenir Frncaa sur l'app store</a></li>
  <li><h3>Android</h3><p>Bientôt sur Google Play, pour Android ${ANDROID_MIN} ou plus récent. Elle parle aux mêmes
    personnes que l'application iPhone.</p>
    <span class="cap off">bientôt</span></li>
  <li><h3>Mac, Windows et Linux</h3><p>Pas de version publiée. L'application Mac est dans le dépôt et se compile depuis
    les sources ; il n'y a pas de version web.</p>
    <a class="cap" href="/fr/open-source">la compiler depuis les sources</a></li>
</ul>
${LEGAL_LINE_FR}`;

const getBandFr = () => `
<section class="final" id="get">
  <h2>Obtenir Frncaa</h2>
  <p class="lede">Sur l'App Store aujourd'hui. Android ensuite.</p>
  ${downloadBlockFr()}
</section>`;

const AS_OF_FR = `<p class="note">tel que nous comprenons chaque produit en ${COMPARED_FR}, d'après ce qu'en dit son
  éditeur. si quelque chose ici est faux ou dépassé, écrivez à
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> et ce sera corrigé.</p>`;

const NOT_HYBRID_FR = `<div class="card vio">
  <span class="lbl">ce que la plupart des produits n'écriraient pas</span>
  <p><strong>Ce n'est pas un hybride.</strong> La couche de messages est du HQC pur : il n'y a ni
  X25519, ni ML-KEM, ni échange à courbes elliptiques mêlé au secret partagé. La plupart des
  déploiements post-quantiques livrent un hybride précisément pour qu'une faille dans le nouvel
  algorithme, moins étudié, laisse un algorithme classique debout. frncaa n'a pas ce filet.</p>
  <p>TLS se trouve en dessous, mais c'est une couche séparée et non composée, et il se termine en
  périphérie du réseau plutôt que de bout en bout : il protège le trajet, pas le message. Si HQC
  tombe, la couche de messages tombe. Voilà le compromis tel qu'il est, et il faut le peser avant
  de confier à Frncaa quoi que ce soit d'important.</p>
</div>`;

const SERVER_TABLE_FR = scroll(`<table>
<thead><tr><th>ce que le serveur détient</th><th>et ce que cela veut dire</th></tr></thead>
<tbody>
<tr><td class="no">✗ vos messages</td>
    <td>Le contenu est chiffré en AES-256-GCM sous des clés dérivées sur les deux appareils ; aucun
        composant du serveur ne détient ces clés ni ne les a jamais détenues. Rien n'est stocké côté
        serveur : un texte chiffré non remis attend dans la session du broker, en mémoire : 1000
        messages au plus, gardés tant que vous êtes hors ligne depuis moins de sept jours. Au-delà
        de l'une ou l'autre limite, le broker les supprime, les plus anciens d'abord.
        <b>Une exception, et elle dépend de vous :</b> si vous signalez un message, votre copie de
        ce seul message est envoyée avec le signalement, puis supprimée après 90 jours.
        L'application le dit sur l'écran d'envoi. Rien d'autre ne fait sortir le contenu d'un
        message de votre appareil, et rien ne peut le faire sans vous.</td></tr>
<tr><td class="no">✗ l'échange de clés</td>
    <td>Les encapsulations HQC voyagent à l'intérieur du canal de la conversation, que le serveur
        achemine mais ne peut pas ouvrir.</td></tr>
<tr><td class="no">✗ votre adresse e-mail</td>
    <td>Sous aucune forme. Cette ligne indiquait autrefois que la base contenait
        <code>sha256(e-mail en minuscules)</code> pour identifier les abonnés ; le paywall qu'elle
        servait a disparu, et plus aucune adresse n'atteint ce serveur, hachée ou non. Stripe
        détient ce qu'il lui faut pour encaisser un don, et il est le seul.</td></tr>
<tr><td class="no">✗ vos clés privées</td>
    <td>Créées sur l'appareil, gardées dans le trousseau derrière la biométrie, jamais transmises.</td></tr>
<tr><td class="no">✗ le contenu de vos notifications</td>
    <td>La passerelle de notification voit le hachage d'un canal et envoie un « New message »
        générique. Elle ne pourrait pas en déchiffrer un, même si elle le voulait.</td></tr>
<tr><td class="yes">✓ votre clé publique et votre nom d'utilisateur</td>
    <td>Le serveur <b>est</b> l'annuaire : c'est ainsi qu'on vous trouve. La recherche ne se fait
        que sur le nom exact : il n'y a rien à parcourir ni à énumérer.</td></tr>
<tr><td class="yes">✓ votre réseau de contacts</td>
    <td>Stocké sous forme de lignes qui nomment les deux identifiants. Un identifiant est le
        <code>sha256</code> d'une clé publique : c'est un engagement, pas une anonymisation, et
        quiconque détient la clé peut le recalculer. Nous n'allons pas enjoliver : ces lignes
        <b>sont</b> la relation, et une compromission du serveur les expose.</td></tr>
<tr><td class="yes">✓ vos groupes</td>
    <td>Stockés sous forme de lignes qui nomment l'identifiant d'un groupe, son administrateur et
        chaque membre, avec les invitations sans réponse : c'est ainsi que le broker sait qui peut
        joindre qui. Le nom d'un groupe n'y figure pas ; il voyage dans les messages chiffrés.
        Comme pour les contacts, ces lignes <b>sont</b> l'appartenance, et une compromission du
        serveur les expose.</td></tr>
<tr><td class="yes">✓ les noms de canaux, les tailles et les horaires</td>
    <td>Cloudflare termine TLS et voit la même chose. « Chiffré de bout en bout » ne veut pas dire
        « inobservé », et nous ne prétendons pas le second.</td></tr>
</tbody></table>`);

const LIMITS_FR = `
<div class="card warn"><span class="lbl">le premier contact repose sur la confiance</span>
  <p class="ui">La première fois que vous ajoutez quelqu'un, sa clé est acceptée telle quelle. Les
  numéros de sécurité et un QR code permettent de comparer les clés par un autre canal, et un
  changement de clé affiche un bandeau ; mais la vérification est facultative et la plupart des
  gens la sautent. Une substitution au premier contact est <b>visible pour qui vérifie</b>, pas
  <b>empêchée</b>. Nous ne prétendons pas protéger contre une attaque de l'homme du milieu.</p></div>

<div class="card warn"><span class="lbl">un appareil compromis l'emporte sur tout cela</span>
  <p class="ui">Si quelqu'un a votre appareil déverrouillé, la cryptographie n'y change rien. Le
  modèle de menace du projet arrive à la même conclusion : compromettre le serveur coûte des
  métadonnées et du texte chiffré, et tout le reste se joue sur l'appareil et au premier
  contact.</p></div>

<div class="card warn"><span class="lbl">aucun audit par un tiers</span>
  <p class="ui">Il existe des auto-évaluations suivies selon OWASP ASVS et MASVS. Il y a désormais
  aussi des tests dynamiques : les deux analyseurs qui lisent le réseau avant toute
  authentification sont testés par fuzzing l'un contre l'autre, et une commande fait passer une
  conversation entière (vrai HQC, vrai ratchet, les deux versions du format) dans le Swift
  compilé. Cela a trouvé de vrais bugs, et <a href="/protocol" hreflang="en">la page du
  protocole</a> (en anglais) en décrit certains. Mais ce sont nos propres tests.
  <strong>Aucun test d'intrusion, aucun test de charge, aucune revue externe, aucun audit par un
  tiers.</strong> Tenez « audité » pour un mot que nous n'avons pas mérité.</p>
  <p class="ui note">le pilote par défaut du fuzzer côté Apple est aussi aveugle à la couverture
  (la chaîne d'outils d'Apple ne fournit pas le runtime libFuzzer) : tel quel, c'est une marche
  aléatoire autour d'un corpus de départ plutôt qu'une recherche guidée. c'est une vraie limite,
  et elle est écrite.</p></div>

<div class="card warn"><span class="lbl">aucune récupération, et cela joue dans les deux sens</span>
  <p class="ui">Votre identité est une paire de clés gardée sur un seul appareil, derrière la
  biométrie. Il n'y a pas de réinitialisation de mot de passe, puisqu'il n'y a pas de mot de
  passe, ni de séquestre de clé d'où la refaire. Perdez l'appareil, et l'identité et son
  historique sont perdus. Réenregistrer Face ID les détruit aussi pour l'instant : un défaut
  connu, suivi comme condition de publication, pas encore corrigé.</p></div>

<div class="card warn"><span class="lbl">un code source publié n'est pas un binaire vérifié</span>
  <p class="ui">Le code source de l'application est publié ; la version sur votre téléphone vient
  de l'App Store. <b>Rien ne relie les deux.</b> La compilation n'est pas reproductible : lire le
  code vous dit ce que ce projet a écrit, pas ce qui vous a été livré. C'est le même écart que
  pour toute application distribuée par un store, nommé ici plutôt que laissé à votre découverte.
  Si cela compte, compilez-la depuis le dépôt et utilisez cette version.</p></div>

<div class="card warn"><span class="lbl">l'épinglage TLS n'est pas actif</span>
  <p class="ui">L'application contient le code d'épinglage, mais elle est livrée sans aucune
  empreinte configurée : elle utilise donc aujourd'hui la confiance ordinaire du système. Ne
  comptez pas sur l'épinglage tant que cette ligne n'a pas changé.</p></div>`;

const FAQ_FR = [
  {
    title: "Les bases",
    items: [
      {
        q: "Qu'est-ce que Frncaa ?",
        a: `Frncaa, qui se prononce « Franca » et s'appelait ${FORMER_NAME} jusqu'en décembre 2026, est une
        application de messagerie gratuite pour des conversations privées, à deux ou dans un groupe
        de 32 personnes au plus. Les messages, les
        photos et les vidéos sont chiffrés de bout en bout, les clés sont échangées avec HQC-256, un
        algorithme post-quantique, et l'on s'inscrit avec un nom d'utilisateur plutôt qu'un numéro
        de téléphone. Le serveur et le cœur cryptographique sont open source.`,
      },
      {
        q: "Frncaa est-il gratuit ?",
        home: true,
        a: `Oui. Toutes les fonctions sont gratuites pour tout le monde : pas de publicité, pas d'achats
        intégrés, pas d'offre payante. Les serveurs coûtent ${COSTS_TOTAL_FR} et sont payés par des
        <a href="/fr/don">dons</a> volontaires, qui ne débloquent rien.`,
      },
      {
        q: "Qui fait Frncaa ?",
        a: `Frncaa est conçu et exploité par une seule personne, Martin Rougeron, en toute
        indépendance. Il n'y a ni entreprise, ni investisseur, ni annonceur derrière le projet.
        <a href="/about" hreflang="en">Qui est derrière Frncaa</a> (en anglais) en dit plus, y compris
        ce qui reste si le développement s'arrête.`,
      },
      {
        q: "Sur quels appareils fonctionne Frncaa ?",
        a: `Sur iPhone et iPad aujourd'hui, gratuitement sur l'<a href="${DOWNLOAD_URL}">App Store</a>,
        avec iOS ${APP_MIN_IOS} ou plus récent. Une application Android arrive sur Google Play.
        L'application Mac se compile depuis les sources mais n'est pas publiée, et il n'y a pas de
        version web. L'application est en anglais.`,
      },
      {
        q: "Faut-il un numéro de téléphone ou une adresse e-mail ?",
        home: true,
        a: `Non. Vous choisissez un nom d'utilisateur et votre téléphone crée une paire de clés ; c'est
        tout le compte. Frncaa ne demande jamais de numéro de téléphone, d'adresse e-mail ni votre
        carnet de contacts.`,
      },
      {
        q: "Comment ajouter quelqu'un ?",
        a: `Tapez son nom d'utilisateur exact dans les contacts (« contacts », puis « add contact ») et
        envoyez une invitation. Il n'y a pas d'annuaire à parcourir : seules les personnes qui
        connaissent votre nom d'utilisateur peuvent vous trouver. Dès que l'invitation est acceptée,
        vous pouvez vous écrire.`,
      },
    ],
  },
  {
    title: "Confidentialité et sécurité",
    items: [
      {
        q: "Que veut dire chiffrement post-quantique ?",
        home: true,
        a: `La plupart des messageries échangent leurs clés avec des mathématiques qu'un ordinateur
        quantique assez grand pourrait casser. Quelqu'un peut enregistrer aujourd'hui un trafic
        chiffré et le déchiffrer plus tard, quand un tel ordinateur existera ; on parle souvent de
        « récolter maintenant, déchiffrer plus tard » (harvest now, decrypt later). Les algorithmes
        post-quantiques sont conçus pour y résister. Frncaa en utilise un, HQC-256, pour chaque
        échange de clés. La page sur la
        <a href="/fr/messagerie-post-quantique">messagerie post-quantique</a> l'explique en détail.`,
      },
      {
        q: "Qu'est-ce que HQC-256 ?",
        a: `HQC est un mécanisme d'encapsulation de clé construit sur des codes correcteurs d'erreurs.
        Le NIST l'a retenu pour normalisation en mars 2025, comme second mécanisme post-quantique
        d'encapsulation de clé aux côtés de ML-KEM. Frncaa utilise son jeu de paramètres le plus
        fort, HQC-256 (niveau de sécurité 5 du NIST), pour échanger les clés, et AES-256-GCM pour
        chiffrer les messages eux-mêmes.`,
      },
      {
        q: "Le chiffrement de Frncaa est-il un hybride d'algorithmes classiques et post-quantiques ?",
        a: `Non, ce n'est pas un hybride. Beaucoup de produits combinent un algorithme post-quantique
        avec un algorithme classique, pour qu'une faille dans le plus récent laisse le plus ancien
        debout. La couche de messages de Frncaa utilise HQC-256 seul : si HQC était cassé, elle le
        serait aussi. Nous le disons clairement pour que vous puissiez en juger.`,
      },
      {
        q: "Frncaa peut-il lire mes messages ?",
        home: true,
        a: `Non. Les messages sont chiffrés sur votre appareil et seul l'appareil de l'autre personne
        détient la clé qui les ouvre ; le serveur transmet un texte chiffré qu'il ne peut pas lire.
        La seule exception dépend de vous : quand vous signalez un message, votre copie de ce seul
        message est envoyée avec le signalement.`,
      },
      {
        q: "Que voit le serveur de Frncaa ?",
        a: `Votre nom d'utilisateur et votre clé publique, qui sont vos contacts, dans quels groupes
        vous êtes et qui d'autre s'y trouve, et quand et combien de données circulent. Il ne voit
        ni ce que vous écrivez, ni le nom d'un groupe, ni vos clés privées, ni numéro de
        téléphone, ni adresse e-mail. La <a href="/fr/securite#server">page sécurité</a> donne la
        liste complète.`,
      },
      {
        q: "Frncaa a-t-il été audité par un tiers ?",
        a: `Pas encore. Le code est public et le projet le teste et le relit, mais il n'y a eu ni audit
        par un tiers ni test d'intrusion. Tenez-en compte avant de lui confier quoi que ce soit
        d'important.`,
      },
      {
        q: "Que se passe-t-il si je perds mon téléphone ?",
        a: `Votre identité est une clé qui n'existe que sur votre appareil, et il n'y a aucune
        récupération : pas de mot de passe à réinitialiser, pas de sauvegarde chez nous. Un nouveau
        téléphone, c'est une nouvelle identité, et vos contacts vous ajoutent à nouveau.`,
      },
      {
        q: "Puis-je utiliser un compte sur plusieurs appareils ?",
        a: `Pas encore. Une identité vit sur un seul appareil.`,
      },
      {
        q: "Comment savoir si je parle à la bonne personne ?",
        a: `Ouvrez le contact et comparez le numéro de sécurité (« safety number »), ou scannez son QR
        code, en personne ou par un autre canal. L'en-tête de la conversation indique alors que le
        contact est vérifié, et un contact dont la clé change est signalé.`,
      },
    ],
  },
  {
    title: "Open source",
    items: [
      {
        q: "Frncaa est-il open source ?",
        a: `Le serveur, le cœur cryptographique et l'infrastructure sont open source sous AGPL-3.0, et
        tout se trouve dans <a href="${ORG_URL}">un seul dépôt GitHub public</a>. Le code source des
        applications y est publié aussi, sous une licence (PolyForm Strict) qui permet à chacun de
        les lire, de les compiler et de les vérifier, mais pas de les redistribuer. La
        <a href="/fr/open-source">page open source</a> donne les détails.`,
      },
      {
        q: "Puis-je héberger mon propre serveur Frncaa ?",
        a: `Oui. Le serveur est sous AGPL-3.0, et l'application peut rejoindre un serveur que vous
        hébergez : indiquez son adresse comme serveur d'attache (« home server ») en créant un
        profil. Il n'y a pas besoin de recompiler l'application.`,
      },
    ],
  },
  {
    title: "Fonctions",
    items: [
      {
        q: "Frncaa a-t-il des conversations de groupe ou des appels ?",
        a: `Il a des conversations de groupe, jusqu'à 32 personnes. On y entre en acceptant
        l'invitation de son administrateur, et chaque message est chiffré séparément pour chaque
        membre : un groupe n'a donc pas de clé partagée à voler. Il n'y a pas d'appels audio ou
        vidéo ni de messages vocaux. Si vous en avez besoin aujourd'hui, une autre messagerie
        conviendra mieux ; le <a href="/fr/comparer">comparatif</a> dit laquelle.`,
      },
      {
        q: "Comment fonctionnent les photos et les vidéos dans Frncaa ?",
        a: `Elles sont chiffrées sur votre appareil avant d'être envoyées. Rien de ce qu'un contact
        envoie n'est téléchargé tant que vous n'avez pas activé les photos ou les vidéos pour ce
        contact, chaque fichier est ouvert dans un bac à sable, et une vérification qui ne tourne
        que sur votre appareil floute ce qu'elle juge sensible.`,
      },
      {
        q: "Qu'est-ce que @helper, et Frncaa utilise-t-il de l'IA ?",
        a: `Chaque nouveau compte commence avec un contact, @helper, un compte tenu par le projet qui
        répond aux questions sur l'application. Il ne répond par IA (Claude Haiku, d'Anthropic)
        qu'après que vous lui avez envoyé <code>/ai on</code> ; à partir de là, le texte que vous
        envoyez dans cette seule conversation part chez Anthropic pour rédiger la réponse. Vos
        autres conversations, vos contacts et vos clés ne l'atteignent jamais, et
        <code>/ai off</code> l'arrête.`,
      },
      {
        q: "Frncaa affiche-t-il des accusés de lecture ou un indicateur de saisie ?",
        a: `Non. Vous voyez si un message a été envoyé et remis. Personne ne voit si vous avez lu le
        sien ni si vous êtes en train d'écrire.`,
      },
    ],
  },
  {
    title: "Votre compte et le projet",
    items: [
      {
        q: "Comment supprimer mon compte Frncaa ?",
        a: `Dans l'application : « settings », puis « account », puis « delete my account ». Le compte
        est supprimé du serveur et de votre appareil, et c'est irréversible.`,
      },
      {
        q: "Comment Frncaa est-il financé ?",
        a: `Par des <a href="/fr/don">dons</a> faits sur ce site. Un don ne débloque rien ; il aide à
        payer une facture de serveurs publiée ligne par ligne.`,
      },
      {
        q: "Que vaut Frncaa face à Signal ?",
        a: `Signal a des appels audio et vidéo, des années d'examen indépendant et un protocole
        post-quantique hybride, et il faut un numéro de téléphone pour s'y inscrire. Frncaa ne
        demande qu'un nom d'utilisateur et vous laisse héberger votre serveur, mais il est plus
        jeune, bien plus petit et non audité, il n'a pas d'appels, et ses groupes s'arrêtent à 32
        personnes. La
        <a href="/fr/comparer">page de comparaison</a> donne le tableau complet.`,
      },
    ],
  },
];
const HOME_FAQ_FR = FAQ_FR.flatMap((group) => group.items).filter((item) => item.home);

const homePageFr = shell(
  {
    title: "Frncaa · messagerie open source, sans numéro de téléphone",
    path: "fr",
    desc:
      "Frncaa est une messagerie gratuite et open source pour iPhone et iPad : chiffrement de " +
      "bout en bout post-quantique (HQC-256), sans numéro de téléphone.",
    data: faqLd(HOME_FAQ_FR),
  },
  `
<section class="hero">
  <canvas id="field" aria-hidden="true"></canvas>
  <div class="hero-copy">
    <h1>La messagerie open source au <em>chiffrement post-quantique</em>, <em>sans numéro de téléphone</em></h1>
    <p class="lede">Frncaa est une application gratuite pour des conversations privées, à deux ou
    en petit groupe. Les
    messages, les photos et les vidéos sont chiffrés de bout en bout, vous vous inscrivez avec un
    nom d'utilisateur et rien d'autre, et tout le code est sur GitHub.</p>
    <div class="caps">
      ${FIRST_CAPS_FR}
    </div>
    <p class="note">gratuite, pour iPhone et iPad avec iOS ${APP_MIN_IOS} ou plus récent. android
    arrive sur google play. l'application est en anglais.</p>
    ${LEGAL_LINE_FR}
  </div>
</section>

${block(
  "features",
  "Ce que fait l'application",
  `
  <ul class="feats">
    <li><span class="tile" aria-hidden="true">&gt;_</span><h3>Des messages, à deux ou en groupe</h3>
      <p>Chiffrés sur votre appareil avant de le quitter, pour chaque personne séparément. Un
      groupe compte 32 personnes au plus. Il n'y a ni accusé de lecture ni indicateur de
      saisie.</p></li>
    <li><span class="tile" aria-hidden="true">[]</span><h3>Des photos et des vidéos</h3>
      <p>Chiffrées avant l'envoi. Rien de ce qu'un contact envoie n'est téléchargé tant que vous
      ne l'avez pas autorisé pour ce contact, et chaque fichier est ouvert dans un bac à
      sable.</p></li>
    <li><span class="tile" aria-hidden="true">@</span><h3>Un nom d'utilisateur, pas un numéro</h3>
      <p>Vos amis vous trouvent en tapant votre nom d'utilisateur exact. Il n'y a pas d'annuaire
      à parcourir ni de carnet d'adresses à envoyer.</p></li>
    <li><span class="tile" aria-hidden="true">##</span><h3>La preuve de qui vous parle</h3>
      <p>Comparez un numéro de sécurité ou scannez un QR code. La conversation indique si un
      contact est vérifié, et signale une clé qui change.</p></li>
    <li><span class="tile" aria-hidden="true">**</span><h3>Verrouillée par Face ID ou votre code</h3>
      <p>Vos clés restent dans le stockage protégé de l'appareil. L'application se verrouille
      quand elle quitte l'écran et se masque dans le sélecteur d'applications.</p></li>
    <li><span class="tile" aria-hidden="true">!</span><h3>Bloquer et signaler, au même endroit</h3>
      <p>Chaque contact a un seul écran pour vérifier, bloquer, signaler et supprimer. Un
      signalement n'envoie que le message que vous choisissez.</p></li>
    <li><span class="tile" aria-hidden="true">ai</span><h3>@helper, avec de l'IA si vous le demandez</h3>
      <p>Un premier contact qui répond aux questions sur l'application. Ses réponses par IA sont
      désactivées tant que vous n'envoyez pas <code>/ai on</code>, et seule cette conversation
      est partagée.</p></li>
    <li><span class="tile" aria-hidden="true">~/</span><h3>Votre propre serveur, si vous le voulez</h3>
      <p>Le serveur est open source. Hébergez le vôtre, et l'application le rejoint depuis un
      réglage, sans recompilation.</p></li>
  </ul>
  <p class="aside">ce que l'application n'a pas : pas d'appels, pas de messages vocaux. pas de
  version web. les notifications disent seulement « new
  message ».</p>`,
  "Frncaa est une application de discussion chiffrée de bout en bout, utilisable sans numéro de téléphone ni adresse e-mail. " +
    "Elle fait de petites conversations privées, et s'efforce de bien les faire.",
)}

${block(
  "protection",
  "Comment elle vous protège",
  `
  <div class="grid shot">
    <div class="solo">
      ${shot("contact", "L'écran d'un contact dans Frncaa : vérifier un numéro de sécurité, renouveler les clés, réinitialiser une session, autoriser ou refuser les photos de cette personne.")}
    </div>
    <div>
      <ul class="points">
        <li><h3>Vous seuls détenez les clés</h3>
          <p>Les messages sont chiffrés sur votre appareil avec AES-256-GCM et ouverts sur celui
          de l'autre personne. Le serveur transmet un texte chiffré dont il n'a pas la clé.</p></li>
        <li><h3>Post-quantique dès le premier message</h3>
          <p>Les clés sont échangées avec HQC-256, un algorithme retenu par le NIST pour
          normalisation : un enregistrement du trafic d'aujourd'hui n'est donc pas quelque chose
          qu'un futur ordinateur quantique pourra ouvrir. C'est le chiffrement post-quantique,
          dit aussi résistant au quantique. Les clés changent au fil de la conversation, ce qui
          limite ce qu'une clé volée peut révéler.</p></li>
        <li><h3>Le serveur en sait peu, et nous disons quoi</h3>
          <p>Il voit votre nom d'utilisateur, qui sont vos contacts, et quand des données
          circulent. Il ne voit jamais ce que vous écrivez.</p></li>
      </ul>
      <div class="card warn"><span class="lbl">à savoir avant tout</span>
        <ul class="bare">
          <li>Il n'y a eu <a href="/assurance" hreflang="en">aucun audit indépendant</a> à ce jour.</li>
          <li>Le chiffrement repose sur HQC-256 seul : ce n'est pas un hybride avec un algorithme plus ancien.</li>
          <li>Téléphone perdu, compte perdu : il n'y a aucune récupération.</li>
        </ul>
      </div>
      <p class="more"><a href="/fr/securite">comment Frncaa protège vos messages</a> ·
      <a href="/fr/securite#limits">toutes les limites</a> ·
      <a href="/protocol" hreflang="en">le protocole, octet par octet (en anglais)</a></p>
    </div>
  </div>`,
  "Chiffré sur votre téléphone, ouvert sur le sien, et nulle part entre les deux.",
)}

${block(
  "promises",
  "Trois promesses",
  `
  <ul class="vows">
    <li><h3>Frncaa reste gratuit</h3>
      <p>Toutes les fonctions, pour tout le monde. Pas de publicité, pas d'achats intégrés, pas
      d'offre payante, ni maintenant ni plus tard. Les dons paient la facture des serveurs et ne
      débloquent rien.</p></li>
    <li><h3>Pas de numéro de téléphone, pas d'e-mail, pas de pistage</h3>
      <p>Nous ne demanderons jamais de numéro de téléphone ni d'adresse e-mail pour utiliser
      Frncaa. L'application et ce site ne contiennent ni mesure d'audience ni traceur
      publicitaire, et nous ne vendrons jamais vos données ni ne les transmettrons à des
      annonceurs. Deux choses n'atteignent une autre entreprise que si vous les activez
      vous-même : les rapports de plantage, et votre conversation avec @helper une fois ses
      réponses par IA activées.</p></li>
    <li><h3>Le code reste public</h3>
      <p>Le code source des applications reste publié, et le serveur reste open source sous
      AGPL-3.0. Si nous vous décevons un jour, vous pourrez lire exactement ce qui a changé et
      héberger votre propre serveur à la place.
      <a href="/fr/open-source">Ce que contient le dépôt, et ses licences</a>.</p></li>
  </ul>
  <p class="aside">promis le ${longDateFr(PROMISED_DAY)}.</p>
  <p class="who">Frncaa est conçu et exploité par
  <a href="/about" hreflang="en">une seule personne, Martin Rougeron</a>, sans entreprise, sans
  investisseur et sans annonceur derrière le projet. Il vit de dons, et
  <a href="/fr/don">la facture est publiée ligne par ligne</a>. Si vous avez besoin
  d'appels aujourd'hui, ce n'est pas encore la bonne application, et
  <a href="/fr/comparer">le comparatif</a> le dit.</p>`,
  "Les fonctions changent. Celles-ci non, et elles sont écrites pour que vous puissiez nous y tenir.",
)}

${block(
  "questions",
  "Questions fréquentes",
  `
  <div class="qa">
  ${HOME_FAQ_FR.map((item) => `<div><h3>${item.q}</h3><p>${item.a}</p></div>`).join("\n  ")}
  </div>
  <p class="more"><a href="/fr/faq">toutes les questions</a></p>`,
)}

<section class="final" id="get">
  <h2>Obtenir Frncaa</h2>
  <p class="lede">Sur l'App Store aujourd'hui. Android ensuite.</p>
  ${downloadBlockFr()}
</section>
`,
);

const securityPageFr = shell(
  {
    title: "Sécurité de Frncaa : chiffrement post-quantique",
    path: "fr/securite",
    desc:
      "Ce que Frncaa chiffre et comment : chiffrement de bout en bout avec HQC-256 post-quantique " +
      "et AES-256-GCM, ce que le serveur voit, et les limites à connaître.",
  },
  `<div class="doc">
  <h1>Comment Frncaa protège vos messages</h1>
  <p class="lede">En bref : seuls vous et la personne à qui vous parlez pouvez lire ce que vous
  envoyez. Cette page dit comment, ce que le serveur voit malgré tout, et où la protection
  s'arrête. <a href="/protocol" hreflang="en">Le protocole, octet par octet</a>, a sa propre
  page, en anglais.</p>
</div>

${figs(
  figure(
    FIG_RELAY_FR,
    "Scellé sur votre téléphone, ouvert sur le sien",
    `Le serveur au milieu transmet un message et ne détient aucune clé qui l'ouvre. <a href="#server">Ce qu'il voit malgré tout</a> est listé plus bas.`,
  ),
  figure(
    FIG_HARVEST_FR,
    "Enregistré aujourd'hui, attaqué plus tard",
    "Un trafic enregistré maintenant peut attendre un ordinateur quantique, et un échange de clés classique s'ouvre alors. Ici, chaque échange de clés d'une conversation est HQC-256, conçu pour que ce ne soit pas le cas.",
  ),
  figure(
    FIG_TURNS_FR,
    "Des clés qui ne restent pas",
    "Chaque côté remplace ses clés au fil des échanges : une clé prise sur un téléphone cesse de servir après l'échange suivant.",
  ),
)}

${block(
  "end-to-end",
  "Chiffré sur votre appareil, ouvert sur le sien",
  `
  <p>Frncaa est chiffré de bout en bout (E2EE) par défaut, dans chaque conversation, sans rien à
  activer. Chaque message, photo et vidéo est chiffré sur votre appareil avec AES-256-GCM, sous
  une clé qui n'existe que sur votre appareil et sur celui de votre contact. Le serveur au milieu
  relaie un texte chiffré. Il ne détient aucune clé qui l'ouvre, et n'en a jamais détenu.</p>
  <p>Les notifications ne portent aucun contenu non plus : le service de notification apprend
  seulement que quelque chose est arrivé, et votre téléphone affiche « New message ».</p>`,
)}

${block(
  "post-quantum",
  "Conçu pour tenir face aux ordinateurs quantiques",
  `
  <p>Deux appareils doivent s'accorder sur une clé avant de chiffrer quoi que ce soit. La plupart
  des messageries le font avec des mathématiques à base de courbes elliptiques, qu'un ordinateur
  quantique assez grand casserait. Aucun ordinateur de ce genre n'existe aujourd'hui, mais un
  trafic chiffré peut être enregistré maintenant et déchiffré quand il y en aura un. C'est le
  problème « récolter maintenant, déchiffrer plus tard », et il compte pour tout ce qui doit
  rester privé dans dix ou vingt ans.</p>
  <p>La cryptographie post-quantique, dite aussi résistante au quantique, est la réponse : des
  mathématiques que ni les ordinateurs d'aujourd'hui ni un ordinateur quantique ne savent casser,
  en l'état des connaissances. Frncaa échange chaque clé avec <strong>HQC-256</strong>, un
  mécanisme d'encapsulation de clé (KEM) post-quantique issu de la cryptographie à base de
  codes, construit sur des codes correcteurs d'erreurs. Le NIST a retenu HQC pour normalisation
  en mars 2025, et Frncaa utilise son jeu de paramètres le plus fort.</p>
  ${NOT_HYBRID_FR}`,
)}

${block(
  "ratchet",
  "Des clés qui changent sans cesse",
  `
  <p>Avec une seule clé durable, un seul vol révélerait tout, le passé comme l'avenir. La
  première clé n'est donc qu'un point de départ. Chaque message est chiffré sous sa propre clé,
  dérivée un cran plus loin le long d'une chaîne puis détruite, ce qui donne la
  <strong>confidentialité persistante</strong> (forward secrecy) : une clé volée aujourd'hui
  n'ouvre pas les messages d'hier.</p>
  <p>Les deux appareils refont aussi un échange HQC-256 au fil de la conversation, ce qui donne
  la <strong>sécurité après compromission</strong> (post-compromise security) : une conversation
  se rétablit après la fuite d'une clé. Les cryptographes appellent cette construction un double
  ratchet ; celui de Frncaa est post-quantique, entraîné par HQC-256 là où d'autres utilisent
  Diffie-Hellman.</p>`,
)}

${block(
  "groups",
  "Conversations de groupe",
  `
  <p>Un groupe n'a pas de clé à lui. Chaque message est scellé une fois pour chaque membre, sur
  la conversation que vous partagez déjà avec ce membre : un groupe garde donc ce qu'a une
  paire, la confidentialité persistante, la sécurité après compromission, et rien de ce que
  détient un membre n'ouvre ce qui a été scellé pour un autre. Un groupe compte 32 personnes au
  plus.</p>
  <p>Seul l'administrateur d'un groupe y ajoute ou en retire quelqu'un, chacun peut le quitter,
  et l'on n'y entre qu'en acceptant l'invitation d'un contact. Le serveur garde la liste des membres pour acheminer les
  messages, mais votre application ne croit à un nouveau membre que si le message scellé de
  l'administrateur le nomme. Rien n'est scellé pour une personne que vous avez bloquée et
  rien de ce qu'elle écrit ne vous est montré, dans un groupe comme ailleurs.</p>`,
)}

${block(
  "identity",
  "Votre identité est une clé, pas un compte",
  `
  <p>Il n'y a ni mot de passe, ni numéro de téléphone, ni adresse e-mail derrière un compte
  Frncaa. Votre identité est une paire de clés créée sur votre téléphone et gardée dans son
  stockage protégé, derrière Face ID ou votre code. Elle n'est jamais envoyée nulle part.</p>
  <p>Cela a un coût, et il est voulu : personne ne peut réinitialiser votre compte, nous compris,
  donc personne ne peut être amené à le remettre à quelqu'un d'autre. Si vous perdez l'appareil,
  l'identité est perdue.</p>
  <p>Pour être sûr qu'un contact est bien la personne qu'il dit être, comparez le
  <strong>numéro de sécurité</strong> (« safety number ») affiché sur son écran avec celui du
  vôtre, ou scannez son QR code. L'application indique si chaque contact est vérifié, et signale
  un contact dont la clé change.</p>`,
)}

${block(
  "media",
  "Photos et vidéos",
  `
  <p>Les photos et les vidéos sont chiffrées sur votre appareil avant d'être envoyées, et la clé
  voyage à l'intérieur de la conversation chiffrée. Les recevoir est votre choix, contact par
  contact : rien de ce qu'un contact envoie n'est téléchargé tant que vous n'avez pas activé les
  photos ou les vidéos venant de cette personne.</p>
  <p>Les fichiers image et vidéo sont un moyen classique d'attaquer un téléphone : chaque fichier
  est donc ouvert dans un bac à sable, à l'écart de vos clés et de vos messages. Une vérification
  qui ne tourne que sur votre appareil floute ce qu'elle juge sensible, et n'en informe
  personne.</p>`,
)}

${block(
  "server",
  "Ce que le serveur voit, et ce qu'il ne voit pas",
  `
  <p>Le serveur est un relais et un annuaire. « Il ne peut pas lire vos messages » est vrai, et
  plus étroit que « il ne sait rien de vous » : voici donc la liste complète.</p>
  ${SERVER_TABLE_FR}`,
)}

${block(
  "limits",
  "Les limites à connaître",
  `
  <p>Tout ce qui prétend vous protéger devrait dire où il s'arrête. Ces limites viennent du
  modèle de menace du projet lui-même.</p>
  ${LIMITS_FR}`,
)}

${block(
  "protocol",
  "Vérifiez par vous-même",
  `
  <p>Tout ce qui précède décrit du code que vous pouvez lire.
  <a href="/protocol" hreflang="en">Le protocole</a> (en anglais) détaille la poignée de main, le
  ratchet et le format des messages, et le <a href="${ORG_URL}">dépôt</a> contient le code
  lui-même. <a href="/assurance" hreflang="en">Ce qui a été vérifié, et par qui</a> (en anglais)
  liste les modèles vérifiés par machine et les tests.</p>
  <p>Vous avez trouvé un problème de sécurité ? Signalez-le en privé par un
  <a href="${ORG_URL}/security/advisories/new">avis de sécurité GitHub</a>, ou par e-mail à
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. La recherche menée de bonne foi est
  bienvenue.</p>`,
)}
${getBandFr()}
`,
);

const comparePageFr = shell(
  {
    title: "Frncaa face à Signal, WhatsApp, Telegram et iMessage",
    path: "fr/comparer",
    desc:
      "Frncaa à côté de Signal, WhatsApp, Telegram, iMessage et SimpleX : inscription, " +
      "chiffrement, post-quantique, open source, et là où Frncaa est plus faible.",
  },
  `<div class="doc">
  <h1>Frncaa comparé aux autres messageries</h1>
  <p class="lede">Cette page est là pour vous aider à choisir, y compris quand le bon choix n'est
  pas Frncaa. Pour beaucoup, ce ne sera pas lui : il est jeune et petit, et il n'a pas
  d'appels.</p>
  <p class="lede">Si vous cherchez une alternative à Signal ou une alternative à WhatsApp, voici
  ce qu'il vaut la peine de peser dans toute messagerie sécurisée : l'inscription sans numéro de
  téléphone, le chiffrement de bout en bout par défaut, l'échange de clés post-quantique, et un
  code open source.</p>
</div>

${figs(
  figure(
    FIG_SIGNUP_FR,
    "Ce que vous donnez pour commencer",
    "Frncaa demande un nom d'utilisateur et rien d'autre : ni numéro de téléphone, ni e-mail, ni carnet d'adresses.",
  ),
  figure(
    FIG_PQ_FR,
    "Post-quantique, et pas un hybride",
    `Frncaa utilise HQC-256 seul. Signal, iMessage et SimpleX associent un algorithme post-quantique à un algorithme classique, ce qui est la conception la plus prudente. <a href="/fr/messagerie-post-quantique">Ce que post-quantique veut dire dans une messagerie</a>.`,
  ),
  figure(
    FIG_HAS_FR,
    "Ce qui manque",
    "Pas d'appels, pas de messages vocaux, pas d'audit indépendant. Si l'un d'eux vous est nécessaire, une autre messagerie de cette page est le meilleur choix.",
  ),
)}

${block(
  "table",
  "Côte à côte",
  `${scroll(`<table class="cmp">
<thead><tr><th></th><th>Frncaa</th><th>Signal</th><th>WhatsApp</th><th>Telegram</th><th>iMessage</th><th>SimpleX</th></tr></thead>
<tbody>
<tr><th scope="row">Pour s'inscrire, vous donnez</th>
  <td>un nom d'utilisateur</td><td>un numéro de téléphone</td><td>un numéro de téléphone</td><td>un numéro de téléphone</td>
  <td>un compte Apple</td><td>rien</td></tr>
<tr><th scope="row">Chiffré de bout en bout par défaut</th>
  <td class="yes">oui</td><td class="yes">oui</td><td class="yes">oui</td>
  <td class="no">non, seulement dans les échanges secrets</td><td class="yes">oui</td><td class="yes">oui</td></tr>
<tr><th scope="row">Échange de clés post-quantique</th>
  <td>oui, HQC-256 seul</td><td>oui, hybride</td><td>non annoncé</td><td class="no">non</td>
  <td>oui, hybride</td><td>oui, hybride</td></tr>
<tr><th scope="row">Code source</th>
  <td>tout est public ; serveur et cœur open source, applications lisibles</td>
  <td>open source, applications et serveur</td><td class="no">fermé</td>
  <td>applications open source, serveur fermé</td><td class="no">fermé</td><td>open source</td></tr>
<tr><th scope="row">Héberger son propre serveur</th>
  <td class="yes">oui</td><td class="no">non</td><td class="no">non</td><td class="no">non</td>
  <td class="no">non</td><td class="yes">oui</td></tr>
<tr><th scope="row">Conversations de groupe</th>
  <td class="yes">oui, jusqu'à 32 personnes</td><td class="yes">oui</td><td class="yes">oui</td><td class="yes">oui</td>
  <td class="yes">oui</td><td class="yes">oui</td></tr>
<tr><th scope="row">Appels audio et vidéo</th>
  <td class="no">non</td><td class="yes">oui</td><td class="yes">oui</td><td class="yes">oui</td>
  <td>via FaceTime</td><td class="yes">oui</td></tr>
<tr><th scope="row">Audit de sécurité indépendant</th>
  <td class="no">non</td><td class="yes">oui, et des années d'études universitaires</td>
  <td>du protocole ; les applications sont fermées</td><td>études universitaires de son protocole</td>
  <td>analyse universitaire publiée par Apple</td><td class="yes">oui</td></tr>
<tr><th scope="row">Fonctionne sur</th>
  <td>iPhone et iPad ; Android à venir</td><td>téléphones et ordinateurs</td><td>téléphones, ordinateurs, web</td>
  <td>téléphones, ordinateurs, web</td><td>appareils Apple</td><td>téléphones et ordinateurs</td></tr>
<tr><th scope="row">Qui l'exploite</th>
  <td>une seule personne, indépendante</td><td>une fondation à but non lucratif</td><td>Meta</td>
  <td>une entreprise privée</td><td>Apple</td><td>une petite entreprise</td></tr>
<tr><th scope="row">Comment il est financé</th>
  <td>des dons</td><td>des dons</td><td>l'activité de Meta</td><td>publicité et abonnements</td>
  <td>les appareils d'Apple</td><td>dons et investissement</td></tr>
</tbody></table>`)}
  ${AS_OF_FR}
  <p class="more"><a href="/signal-alternative" hreflang="en">Frncaa et Signal, l'un face à l'autre (en anglais)</a></p>`,
)}

${block(
  "elsewhere",
  "Quand une autre messagerie est le meilleur choix",
  `
  <ul>
    <li><strong>Il vous faut des appels ou des messages vocaux.</strong> Frncaa n'a ni les uns
    ni les autres. Signal et SimpleX ont des appels et sont open source.</li>
    <li><strong>Il vous faut de grands groupes.</strong> Un groupe Frncaa compte 32 personnes au
    plus.</li>
    <li><strong>Il vous faut un logiciel examiné par des experts extérieurs.</strong> Frncaa n'a
    eu aucun audit indépendant. Le protocole de Signal est le plus étudié du domaine.</li>
    <li><strong>Vous voulez un hybride d'ancienne et de nouvelle cryptographie.</strong> Signal,
    iMessage et SimpleX associent un algorithme post-quantique à un algorithme classique. Frncaa
    repose sur HQC-256 seul : un pari délibéré et un risque réel.</li>
    <li><strong>Vos contacts n'installeront pas une application de plus.</strong> Une messagerie
    n'est utile que là où sont vos proches, et le réseau de Frncaa est petit.</li>
    <li><strong>Il vous faut plusieurs appareils ou une application pour ordinateur.</strong> Une
    identité Frncaa vit sur un seul téléphone.</li>
  </ul>`,
)}

${block(
  "here",
  "Quand Frncaa peut vous convenir",
  `
  <ul>
    <li><strong>Vous ne voulez pas donner de numéro de téléphone.</strong> Un nom d'utilisateur
    suffit, et aucun carnet d'adresses n'est envoyé.
    <a href="/fr/messagerie-sans-numero-de-telephone">Ce que change une messagerie sans numéro
    de téléphone</a>.</li>
    <li><strong>« Récolter maintenant, déchiffrer plus tard » vous préoccupe.</strong> Chaque
    échange de clés est post-quantique, dès le premier message.</li>
    <li><strong>Vous voulez une porte de sortie.</strong> Le serveur est open source et
    l'application peut rejoindre celui que vous hébergez.</li>
    <li><strong>Vous voulez quelque chose de petit et de simple.</strong> Des conversations à
    deux ou en petit groupe, sans publicité, sans fil d'actualité, sans rien à acheter.</li>
  </ul>
  <div class="caps">
    <a class="cap go" href="${DOWNLOAD_URL}">obtenir Frncaa sur l'app store</a>
    <a class="cap" href="/fr/securite">comment elle vous protège</a>
  </div>
  <p class="note">l'application est en anglais.</p>`,
)}
`,
);

const faqPageFr = shell(
  {
    title: "FAQ Frncaa : confidentialité, chiffrement et open source",
    path: "fr/faq",
    desc:
      "Réponses sur Frncaa : est-ce gratuit, faut-il un numéro de téléphone, que veut dire " +
      "post-quantique, que voit le serveur, open source, groupes, photos et IA.",
    data: faqLd(FAQ_FR.flatMap((group) => group.items)),
  },
  `<div class="doc faq">
  <h1>Questions et réponses sur Frncaa</h1>
  <p class="lede">Des réponses courtes sur Frncaa, la messagerie chiffrée post-quantique :
  confidentialité, chiffrement de bout en bout, code open source, et ce que l'application fait et
  ne fait pas. Quand un sujet a sa propre page, la réponse y renvoie.</p>
  ${HUD_FR}
  ${FAQ_FR.map(
    (group) =>
      `<h2>${group.title}</h2>\n  ${group.items.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  ")}`,
  ).join("\n  ")}
  <h2>Autre chose ?</h2>
  <p>Écrivez à <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>, ou voyez
  l'<a href="/support" hreflang="en">aide</a> (en anglais).</p>
  <div class="caps">
    ${FIRST_CAPS_FR}
  </div>
  ${LEGAL_LINE_FR}
</div>`,
);

const PQ_QA_FR = [
  {
    q: "Qu'est-ce qu'une messagerie post-quantique ?",
    a: `Une messagerie dont l'échange de clés utilise la cryptographie post-quantique (PQC) : des
    algorithmes choisis pour qu'un ordinateur quantique n'offre aucun raccourci à un attaquant. Les
    messages eux-mêmes restent chiffrés avec un chiffrement symétrique comme AES-256, qu'un
    ordinateur quantique ne casse pas.`,
  },
  {
    q: "Que signifie PQC ?",
    a: `Post-quantum cryptography, cryptographie post-quantique. C'est du logiciel ordinaire qui tourne
    sur les téléphones et les serveurs d'aujourd'hui. Le nom dit ce à quoi elle est conçue pour
    résister, pas ce sur quoi elle tourne.`,
  },
  {
    q: "Le chiffrement post-quantique est-il la même chose que le chiffrement quantique ?",
    a: `Non. La distribution quantique de clés envoie des clés avec du matériel quantique sur des
    liaisons dédiées. La cryptographie post-quantique ne demande aucun matériel particulier : elle
    remplace les mathématiques de l'échange de clés, et une mise à jour de l'application la livre.`,
  },
  {
    q: "Ai-je besoin d'une messagerie post-quantique aujourd'hui ?",
    a: `Cela dépend du temps pendant lequel ce que vous écrivez doit rester privé. Personne n'a montré
    d'ordinateur quantique qui casse les échanges de clés actuels, et personne ne peut dire quand il
    en existera un. Un trafic chiffré enregistré maintenant peut être gardé jusque-là : la question
    est de savoir si un message de cette année compterait encore ce jour-là.`,
  },
  {
    q: "Frncaa est-il résistant au quantique ?",
    a: `Chaque échange de clés dans Frncaa est HQC-256, un algorithme post-quantique que le NIST a
    retenu pour normalisation en mars 2025. « Résistant au quantique » et « quantum-safe » désignent
    cet objectif de conception. Ce n'est pas une preuve, et aucun algorithme de ce genre n'en a.
    Frncaa n'a pas non plus eu d'audit de sécurité indépendant.`,
  },
  {
    q: "Le chiffrement post-quantique alourdit-il une messagerie ?",
    a: `Oui, surtout au début. Dans Frncaa, le premier message d'une conversation pèse environ 58 ko,
    parce qu'il transporte des clés et des textes chiffrés post-quantiques. Un message ordinaire
    fait ensuite 390 octets, et un message qui renouvelle aussi les clés environ 22 ko.`,
  },
];

const pqPageFr = shell(
  {
    title: "La messagerie post-quantique (PQC) expliquée",
    path: "fr/messagerie-post-quantique",
    desc:
      "Ce que la cryptographie post-quantique (PQC) change dans une messagerie : récolter " +
      "maintenant, déchiffrer plus tard, ML-KEM et HQC, hybride ou non.",
    data: faqLd(PQ_QA_FR),
  },
  `<div class="doc">
  <h1>La messagerie post-quantique, expliquée</h1>
  <p class="lede">Une messagerie post-quantique échange ses clés avec de la cryptographie
  post-quantique (PQC) : des mathématiques choisies pour qu'un ordinateur quantique n'offre aucun
  raccourci à un attaquant. Cette page explique pourquoi cela compte pour les messages envoyés
  aujourd'hui, ce qui change dans l'application, et quelles messageries en disposent.</p>
  <p class="lede">Elle est écrite par la personne qui développe Frncaa, une messagerie
  post-quantique : elle dit donc aussi où Frncaa se situe parmi les autres, y compris là où il
  est le choix le moins prudent. On cherche ce sujet sous plusieurs noms : messagerie PQC,
  messagerie résistante au quantique, chiffrement post-quantique. Ils désignent la même
  chose.</p>
</div>
${figs(
  figure(
    FIG_HARVEST_FR,
    "Enregistré aujourd'hui, attaqué plus tard",
    "Un trafic enregistré maintenant peut attendre un ordinateur quantique. Un échange de clés classique s'ouvre alors ; un échange post-quantique est conçu pour que ce ne soit pas le cas.",
  ),
  figure(
    FIG_PQ_FR,
    "Qui l'a",
    "Frncaa utilise HQC-256 seul. Signal, iMessage et SimpleX associent un algorithme post-quantique à un algorithme classique.",
  ),
  figure(
    FIG_TURNS_FR,
    "Pas seulement le premier message",
    "Une conversation convient de nouvelles clés en cours de route. Dans Frncaa, chacun de ces échanges est aussi du HQC-256.",
  ),
)}
${block(
  "why",
  "Pourquoi cela compte avant que les ordinateurs quantiques existent",
  `
  <p>Presque toutes les messageries ouvrent une conversation par un échange de clés fondé sur les
  courbes elliptiques ou sur RSA. Un grand ordinateur quantique exécutant l'algorithme de Shor
  résoudrait les problèmes sur lesquels ils reposent, et retrouverait les clés.</p>
  <p>Aucun ordinateur de ce genre n'a été montré publiquement, et personne ne peut dire quand il
  y en aura un. Mais un trafic chiffré peut être copié aujourd'hui et conservé. Celui qui en
  détient une copie n'a qu'à attendre : c'est pourquoi l'on parle de « récolter maintenant,
  déchiffrer plus tard »
  (<a href="/harvest-now-decrypt-later" hreflang="en">harvest now, decrypt later</a>, page en
  anglais). L'attaque commence avant que l'ordinateur existe.</p>
  <p>La question n'est donc pas de savoir si un ordinateur quantique existe aujourd'hui. C'est de
  savoir si ce que vous écrivez cette année devra encore être privé le jour où il y en aura
  un.</p>
  <p>Le chiffre qui protège les messages eux-mêmes n'est pas le point faible. Face à un
  chiffrement symétrique, un ordinateur quantique gagne bien moins, et c'est pourquoi AES-256
  reste dans les conceptions post-quantiques, celle de Frncaa comprise.</p>`,
)}
${block(
  "how",
  "Ce qui change dans une messagerie",
  `
  <p>Une partie change : la façon dont les deux téléphones conviennent d'un secret. La manière
  classique est un échange Diffie-Hellman. La manière post-quantique est un mécanisme
  d'encapsulation de clé, ou KEM. Un côté publie une clé publique ; l'autre s'en sert pour
  produire un texte chiffré et un secret partagé ; seul le détenteur de la clé privée peut
  retrouver le même secret à partir du texte chiffré.</p>
  <p>Tout ce qui suit fonctionne comme avant. Le secret partagé alimente une dérivation de clés,
  et les messages sont chiffrés avec un chiffrement symétrique.</p>
  <p>Trois conséquences pour la conception.</p>
  <ul>
    <li><strong>Les clés et les textes chiffrés sont plus gros.</strong> Le tableau ci-dessous
    donne les tailles. Une messagerie les transporte dans son premier message et les stocke sur
    son serveur.</li>
    <li><strong>Un KEM ne signe pas.</strong> Montrer à qui appartient une clé demande autre
    chose : une signature post-quantique ou, comme dans Frncaa, un identifiant qui est un
    hachage des clés elles-mêmes, de sorte qu'une clé substituée donne un autre identifiant.</li>
    <li><strong>Le premier message ne suffit pas.</strong> Une bonne messagerie convient de
    nouvelles clés tout au long d'une conversation, pour qu'une clé volée cesse d'être utile. Si
    ces échanges ultérieurs sont classiques, la protection qu'ils donnent l'est aussi. Une
    messagerie post-quantique renouvelle aussi ses clés avec de la cryptographie
    post-quantique.</li>
  </ul>
  ${scroll(`<table>
<thead><tr><th></th><th>Un côté publie</th><th>L'autre renvoie</th><th>Fondé sur</th></tr></thead>
<tbody>
<tr><th scope="row">X25519, classique</th><td>32 octets</td><td>32 octets</td><td>courbes elliptiques</td></tr>
<tr><th scope="row">ML-KEM-768</th><td>1&nbsp;184 octets</td><td>1&nbsp;088 octets</td><td>réseaux euclidiens</td></tr>
<tr><th scope="row">ML-KEM-1024</th><td>1&nbsp;568 octets</td><td>1&nbsp;568 octets</td><td>réseaux euclidiens</td></tr>
<tr><th scope="row">HQC-256, dans Frncaa</th><td>7&nbsp;237 octets</td><td>14&nbsp;421 octets</td><td>codes correcteurs d'erreurs</td></tr>
</tbody></table>`)}
  <p class="note">tailles tirées de la spécification de chaque algorithme.</p>`,
)}
${block(
  "algorithms",
  "Les algorithmes : ML-KEM et HQC",
  `
  <p>Le NIST, l'organisme de normalisation des États-Unis, mène depuis 2016 un processus public
  pour choisir des algorithmes post-quantiques. Deux mécanismes d'encapsulation de clé en sont
  sortis.</p>
  <ul>
    <li><strong>ML-KEM</strong>, d'abord appelé Kyber, a été publié comme norme FIPS 203 en août
    2024. Il est fondé sur les réseaux euclidiens, et c'est ce qu'utilisent la plupart des
    systèmes déployés.</li>
    <li><strong><a href="/hqc" hreflang="en">HQC</a></strong> a été retenu en mars 2025 comme
    second mécanisme. Il est fondé sur les codes correcteurs d'erreurs : des mathématiques
    différentes, pour qu'une découverte contre les réseaux euclidiens ne laisse pas tout à
    terre.</li>
  </ul>
  <p>Frncaa utilise HQC avec son jeu de paramètres le plus fort, HQC-256 (niveau de sécurité 5
  du NIST), pour chaque échange de clés. HQC a été moins utilisé sur le terrain que ML-KEM, et
  ses clés sont plus grosses. Aucun des deux algorithmes n'est prouvé incassable ; chacun repose
  sur un type de problème étudié depuis des décennies.</p>`,
)}
${block(
  "hybrid",
  "Hybride, ou post-quantique seul",
  `
  <p>La plupart des messageries qui ont ajouté de la cryptographie post-quantique la font
  tourner à côté d'un échange classique et mélangent les deux secrets, de sorte qu'un attaquant
  doit casser les deux. C'est la conception prudente tant que les nouveaux algorithmes sont
  jeunes. Signal, iMessage et SimpleX l'utilisent.</p>
  <p>Frncaa est post-quantique seul, par choix. Son échange de clés est HQC-256, sans algorithme
  classique à côté : un seul mécanisme à implémenter d'après sa spécification, à tester et à
  expliquer, au lieu de deux.</p>
  <p>Le coût est clair. Il n'y a rien en dessous : si HQC était cassé, la couche de messages de
  Frncaa le serait aussi. Si vous voulez la conception hybride, Signal l'a, et il a été bien
  plus étudié que Frncaa.</p>`,
)}
${block(
  "who",
  "Quelles messageries sont post-quantiques",
  `
  ${scroll(`<table>
<thead><tr><th></th><th>Échange de clés post-quantique</th></tr></thead>
<tbody>
<tr><th scope="row">Frncaa</th><td>oui, HQC-256 seul</td></tr>
<tr><th scope="row">Signal</th><td>oui, hybride</td></tr>
<tr><th scope="row">iMessage</th><td>oui, hybride</td></tr>
<tr><th scope="row">SimpleX</th><td>oui, hybride</td></tr>
<tr><th scope="row">WhatsApp</th><td>non annoncé</td></tr>
<tr><th scope="row">Telegram</th><td>non</td></tr>
</tbody></table>`)}
  <p class="note">tel que nous comprenons chaque produit en ${COMPARED_FR}, d'après ce qu'en dit
  son éditeur. <a href="/fr/comparer">le comparatif complet</a> couvre l'inscription, le code
  source, les groupes, les appels et les audits. une correction est bienvenue à
  <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>`,
)}
${block(
  "limits",
  "Ce que le post-quantique ne règle pas",
  `
  <p>« Post-quantique » décrit une propriété de l'échange de clés. Cela ne dit rien du
  reste.</p>
  <ul>
    <li><strong>À qui vous parlez.</strong> Un échange de clés protège une conversation avec
    quiconque détient l'autre clé. Dans Frncaa, le premier contact repose sur la confiance, sauf
    si vous comparez les numéros de sécurité.</li>
    <li><strong>Ce que voit le serveur.</strong> Le chiffrement cache le contenu. Le serveur de
    Frncaa voit toujours les noms d'utilisateur, qui parle à qui, et quand et combien.</li>
    <li><strong>Le téléphone lui-même.</strong> Les messages sont lisibles sur les deux
    appareils. Un logiciel malveillant, ou quelqu'un qui tient le téléphone déverrouillé, les y
    lit.</li>
    <li><strong>La qualité du code.</strong> Un algorithme solide peut être mal implémenté.
    Frncaa n'a eu aucun audit de sécurité indépendant ; son code est public pour pouvoir être
    vérifié.</li>
  </ul>
  <p>La <a href="/fr/securite#limits">page sécurité</a> liste toutes les limites de Frncaa, et
  <a href="/protocol" hreflang="en">le protocole</a> est décrit octet par octet (en anglais).</p>`,
)}
${block(
  "questions",
  "Questions",
  PQ_QA_FR.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  ") +
    `
  <div class="caps">
    <a class="cap go" href="${DOWNLOAD_URL}">obtenir Frncaa sur l'app store</a>
    <a class="cap" href="/fr/securite">comment Frncaa vous protège</a>
    <a class="cap" href="/fr/open-source">lire le code</a>
  </div>
  <p class="note">l'application est en anglais.</p>`,
)}
`,
);

const NO_NUMBER_QA_FR = [
  {
    q: "Puis-je utiliser Frncaa sans carte SIM ?",
    a: `Oui. Frncaa a besoin d'une connexion à Internet et de rien qui vienne du réseau téléphonique :
    il fonctionne donc en Wi-Fi seul, et sur un iPad sans carte SIM.`,
  },
  {
    q: "Frncaa demande-t-il une adresse e-mail à la place ?",
    a: `Non. L'inscription, c'est un nom d'utilisateur. Pas d'e-mail, pas de mot de passe, pas de
    profil à remplir.`,
  },
  {
    q: "Peut-on me trouver sur Frncaa avec mon numéro de téléphone ?",
    a: `Non. Frncaa n'apprend jamais votre numéro et ne lit pas votre carnet d'adresses. Une personne
    vous trouve en tapant votre nom d'utilisateur exact, et vous acceptez ou refusez la demande.`,
  },
];

const noNumberPageFr = shell(
  {
    title: "Une messagerie sans numéro de téléphone",
    path: "fr/messagerie-sans-numero-de-telephone",
    desc:
      "Pourquoi les messageries demandent un numéro de téléphone, ce qu'un numéro révèle, comment " +
      "Frncaa fonctionne avec un nom d'utilisateur, et ce que l'on y perd.",
    data: faqLd(NO_NUMBER_QA_FR),
  },
  `<div class="doc">
  <h1>Une messagerie sans numéro de téléphone</h1>
  <p class="lede">La plupart des messageries demandent un numéro de téléphone avant toute chose.
  Pas Frncaa : vous choisissez un nom d'utilisateur, et l'inscription s'arrête là. Cette page dit
  pourquoi les autres le demandent, ce qu'un numéro révèle, et ce que l'on perd sans lui.</p>

  ${block(
    "why",
    "Pourquoi les messageries demandent un numéro",
    `
  <p>Un numéro de téléphone rend trois services à une messagerie. Il montre qu'un compte
  appartient à quelqu'un qui détient une carte SIM, ce qui freine le spam. Il permet à
  l'application de retrouver les personnes que vous connaissez en comparant les carnets
  d'adresses. Et c'est un moyen de retrouver votre compte quand vous changez de téléphone.</p>`,
  )}

  ${block(
    "cost",
    "Ce qu'un numéro révèle",
    `
  <ul>
    <li><strong>Un lien vers votre nom.</strong> Dans de nombreux pays, une carte SIM est
    enregistrée avec une pièce d'identité : un compte ouvert avec un numéro renvoie donc à une
    personne.</li>
    <li><strong>Le fait que vous utilisez l'application.</strong> Quiconque a votre numéro peut
    en général vérifier que vous avez un compte.</li>
    <li><strong>Votre carnet d'adresses.</strong> Trouver ses amis par numéro suppose d'envoyer
    ses contacts, ou quelque chose de calculé à partir d'eux, au service.</li>
    <li><strong>Une entrée pour quelqu'un d'autre.</strong> Celui qui prend le contrôle de votre
    numéro, par un échange de carte SIM par exemple, peut tenter de prendre le compte.</li>
  </ul>`,
  )}

  ${block(
    "how",
    "Comment Frncaa s'en passe",
    `
  <p>Vous choisissez un nom d'utilisateur. Votre téléphone crée une paire de clés, et cette clé
  est votre identité : le serveur détient un nom d'utilisateur et une clé publique. Il n'y a ni
  numéro de téléphone, ni e-mail, ni envoi du carnet d'adresses. Un ami vous trouve en tapant
  votre nom d'utilisateur exact, il n'y a pas d'annuaire à parcourir, et personne n'est ajouté
  tant que vous n'avez pas accepté.</p>
  <p class="more"><a href="/fr/securite#identity">votre identité est une clé, pas un compte</a> ·
  <a href="/fr/securite#server">ce que voit le serveur</a></p>`,
  )}

  ${block(
    "lose",
    "Ce que l'on y perd",
    `
  <ul>
    <li><strong>Personne ne vous trouve par hasard.</strong> Vous devez donner votre nom
    d'utilisateur aux gens.</li>
    <li><strong>Aucun moyen de revenir.</strong> La clé ne vit que sur votre téléphone. Si vous
    perdez le téléphone, le compte est perdu : il n'y a aucune récupération.</li>
    <li><strong>Un réseau plus petit.</strong> Une messagerie est utile là où sont vos proches,
    et la plupart sont sur une application qui a demandé leur numéro.</li>
  </ul>`,
  )}

  ${block(
    "others",
    "Ce que demandent les autres messageries",
    `
  <p>Signal, WhatsApp et Telegram demandent un numéro de téléphone. iMessage demande un compte
  Apple. SimpleX ne demande rien. Frncaa demande un nom d'utilisateur.</p>
  ${AS_OF_FR}
  <p class="more"><a href="/fr/comparer">Frncaa à côté des messageries que l'on utilise déjà</a></p>`,
  )}

  ${block("answers", "Réponses courtes", NO_NUMBER_QA_FR.map((item) => `<h3>${item.q}</h3><p>${item.a}</p>`).join("\n  "))}
</div>${getBandFr()}
`,
);

/** The donate buttons with French labels: the same form, the same choices. */
const DONATE_FORM_FR = `<form method="POST" action="${CHECKOUT_URL}">
  ${TIERS.map((t, i) => `<button type="submit" name="choice" value="tier${i}">${t.label.replace(/€(\d+) \/ month/, "$1 € / mois")}</button>`).join("")}
  <button type="submit" name="choice" value="once">${ONE_TIME.label.replace(/€(\d+) once/, "$1 € une fois")}</button>
</form>`;

const donatePageFr = shell(
  {
    title: "Faire un don à Frncaa, messagerie libre et gratuite",
    path: "fr/don",
    desc:
      "frncaa est gratuit pour tous et ne vend rien. Voici la facture d'hébergement détaillée " +
      "qui le fait vivre, et la liste honnête de ce qu'un don n'achète pas.",
  },
  `
${sec(
  "cat don/ce-que-c-est",
  `
  <h1>pourquoi frncaa demande des dons</h1>
  <p>Frncaa est une messagerie chiffrée de bout en bout, post-quantique, pour iPhone et iPad.
  Tout est parti d'une question : une seule personne peut-elle construire toute une pile de
  messagerie sur la seule cryptographie post-quantique, depuis le KEM jusqu'en haut : la poignée
  de main, le ratchet, les autorisations du broker, l'infrastructure, les applications ? C'est
  aujourd'hui un vrai produit que des gens utilisent.</p>
  <p>Un don maintient en ligne une messagerie privée, gratuite et open source : sans publicité,
  sans investisseur et sans pistage, avec des serveurs et la facture d'hébergement ci-dessous
  payés par une seule personne.</p>
  <div class="grid">
    <div class="card acc"><i></i>
      <span class="lbl">ce que la plupart des projets nuanceraient</span>
      <p>Ce n'est <strong>pas un hybride</strong>. Il n'y a pas de X25519 en dessous ni de
      ML-KEM mêlé à côté. Presque tous les déploiements post-quantiques sont hybrides, pour que
      casser le nouvel algorithme laisse un algorithme classique debout. frncaa n'a pas ce
      filet : l'échange de clés est HQC-256 et rien d'autre.</p>
      <p class="note">Si HQC tombe, la couche de messages tombe. C'est le pari, dit clairement,
      parce qu'un projet qui n'imprimerait pas sa pire phrase n'a pas mérité le reste de la
      page.</p>
    </div>
    <div class="card brk"><i></i>
      <span class="lbl">pourquoi il faut des dons</span>
      <p>Pas de publicité. Pas de traceurs. Pas de mesure d'audience. Pas d'envoi de contacts.
      Pas d'investisseurs à qui rendre des comptes un jour. Il n'y a ici aucune donnée à vendre
      et aucune intention d'en acquérir, ce qui exclut tous les modèles économiques habituels
      d'une messagerie.</p>
      <p class="note">C'est toute la raison de cette page. Tout autre moyen de payer la facture
      compromettrait ce qu'elle sert à payer.</p>
    </div>
  </div>`,
)}

<hr>

${sec(
  "cat don/ce-que-ca-coute",
  `
  <h2>Ce que coûte le fonctionnement</h2>
  <p>À peu près fixe, chaque mois, que cinq personnes l'utilisent ou cinq mille. Les
  utilisateurs coûtent de la capacité plutôt que de l'argent : c'est pourquoi le produit est
  gratuit plutôt que facturé à l'usage, et pourquoi la demande honnête est une aide pour une
  facture permanente plutôt qu'un prix par personne.</p>
  ${COST_MAP}
  <p class="note">${COSTS_TOTAL_FR}. les libellés de la facture sont en anglais. approximatif et
  arrondi : un chiffre exact serait périmé en un cycle de facturation, et pire pour être faux.
  il ne compte pas le temps, qui est le coût le plus important et n'est pas à vendre.</p>`,
)}

<hr>

${sec(
  "cat don/la-demande",
  `
  <h2>La demande</h2>
  <div class="grid">
    <div>
      ${DONATE_FORM_FR}
      <p class="note">chaque mois à ${TIERS.map((t) => t.label.replace(/€(\d+) \/ month/, "$1 €")).join(", ")},
      ou ${ONE_TIME.label.replace(/€(\d+) once/, "$1 € en une fois")}. pas de compte, pas de formulaire ici,
      rien à remplir sur ce site : stripe prend le relais dès le bouton. la page de remerciement
      est en anglais.</p>
    </div>
    <div class="card warn"><i></i>
      <span class="lbl">ce qu'un don n'est pas</span>
      <ul>
        <li>il n'achète <strong>rien</strong> : toutes les fonctions sont gratuites pour tout le monde, toujours</li>
        <li>il n'est <strong>pas déductible des impôts</strong> ; le projet n'est pas un organisme caritatif enregistré</li>
        <li>il n'y a pas de fondation : il va à la facture d'hébergement d'une seule personne</li>
        <li>il ne promet aucune fonction future, ni aucune durée de vie particulière pour le serveur</li>
      </ul>
      <p class="note">Si vous préférez avoir le logiciel plutôt que le financer, prenez le
      logiciel : l'<a href="${CLIENT_REPO}">application</a> et le
      <a href="${SERVER_REPO}">serveur</a> sont tous deux publiés, et le serveur est sous
      AGPL-3.0. Hébergez le vôtre.</p>
    </div>
  </div>
  <p class="note">stripe demande un nom facultatif au moment du paiement. laissez-le vide et rien
  du tout n'est enregistré ici ; remplissez-le et il apparaît sur la page des
  <a href="${SUPPORTERS_URL}" hreflang="en">soutiens</a> (en anglais), stocké à part, sans rien
  pour le relier à autre chose.</p>

  <h2>Obtenir Frncaa</h2>
  ${downloadBlockFr()}`,
)}
`,
);

const openSourcePageFr = shell(
  {
    title: "Frncaa : messagerie chiffrée open source sur GitHub",
    path: "fr/open-source",
    desc:
      "Tout le code de Frncaa est dans un dépôt GitHub public : un serveur et un cœur Rust sous " +
      "AGPL-3.0 à héberger soi-même, et des applications à lire et compiler.",
    data: ld({
      "@type": "SoftwareSourceCode",
      name: "Frncaa",
      description: "La messagerie Frncaa : applications, serveur, cœur cryptographique et infrastructure.",
      codeRepository: ORG_URL,
      url: `${SITE_ORIGIN}/fr/open-source`,
      license: "https://www.gnu.org/licenses/agpl-3.0.html",
      programmingLanguage: ["Rust", "Swift", "Kotlin", "TypeScript"],
      author: { "@type": "Person", name: "Martin Rougeron" },
    }),
  },
  `<div class="doc">
  <h1>Frncaa est open source, dans un seul dépôt public</h1>
  <p class="lede">Une messagerie privée demande une confiance que des mots ne suffisent pas à
  mériter. Tout le code est donc public : les applications, le serveur, la cryptographie et
  l'infrastructure.</p>
  <p class="lede">Cela fait de Frncaa une messagerie chiffrée open source au sens simple : le
  chiffrement de bout en bout post-quantique est du code Rust lisible sur GitHub, les
  applications se compilent depuis les sources, et le serveur est un logiciel libre que vous
  pouvez héberger.</p>
  <div class="caps">
    <a class="cap go" href="${ORG_URL}">LigneLibre/Frncaa sur github</a>
    <a class="cap" href="${ORG_URL}/issues">signaler un problème</a>
  </div>
</div>

${figs(
  figure(
    FIG_REPO_FR,
    "Un dépôt, deux licences",
    "Le serveur, le cœur Rust, l'enveloppe HQC, l'infrastructure, ce site et la documentation sont sous AGPL-3.0, qui est open source. Les deux dossiers d'applications sont sous PolyForm Strict : chacun peut les lire et les compiler.",
  ),
  figure(
    FIG_CORE_FR,
    "Le même cœur partout",
    "Le protocole et HQC-256 vivent dans un seul cœur Rust. Chaque application et le serveur exécutent ce même code.",
  ),
  figure(
    FIG_BUILD_FR,
    "Compilez-la et hébergez le vôtre",
    "Une version de store ne peut pas encore être reliée aux sources. Si cela compte pour vous, compilez l'application depuis le dépôt ; un seul environnement fixe chaque outil.",
  ),
)}

${block(
  "contents",
  "Ce que contient le dépôt",
  scroll(`<table>
<thead><tr><th>chemin</th><th>ce qui s'y trouve</th></tr></thead>
<tbody>
<tr><td><code>core/</code></td><td>Le cœur Rust : HQC-256, le protocole de chiffrement et le moteur
  client, avec des liaisons pour Swift, Kotlin et Node. Chaque application et le serveur exécutent ce même code.</td></tr>
<tr><td><code>native/hqc/</code></td><td>L'implémentation de HQC-256, compilée depuis un commit amont fixé.</td></tr>
<tr><td><code>apps/apple/</code></td><td>L'application iPhone, iPad et Mac, en Swift.</td></tr>
<tr><td><code>apps/kotlin/</code></td><td>L'application Android, en Kotlin.</td></tr>
<tr><td><code>services/server/</code></td><td>Le serveur : connexion, contacts, distribution des clés et
  règles de qui peut publier où.</td></tr>
<tr><td><code>services/bot/</code></td><td>@helper, un compte ordinaire qui tourne à côté du serveur.</td></tr>
<tr><td><code>infra/</code></td><td>L'infrastructure sous forme de code : Terraform, les hôtes NixOS, la
  configuration du broker de messages et les étapes de déploiement.</td></tr>
<tr><td><code>apps/site/</code></td><td>Ce site.</td></tr>
<tr><td><code>docs/</code></td><td>L'architecture, le protocole, et les procédures d'exploitation.</td></tr>
</tbody></table>`),
)}

${block(
  "licences",
  "Les licences, en clair",
  `
  <p>Deux licences, réparties par dossier.</p>
  ${scroll(`<table>
<thead><tr><th>quoi</th><th>licence</th><th>ce que vous pouvez faire</th></tr></thead>
<tbody>
<tr><td>Le serveur, le cœur Rust, l'enveloppe HQC, l'infrastructure, ce site et la documentation</td>
  <td><b>AGPL-3.0</b>, open source</td>
  <td>L'utiliser, le modifier et l'exploiter, y compris comme service, tant que vos modifications restent sous AGPL.</td></tr>
<tr><td>Les applications : <code>apps/apple/</code> et <code>apps/kotlin/</code></td>
  <td><b>PolyForm Strict 1.0.0</b>, sources disponibles</td>
  <td>Les lire, les compiler et les utiliser à toute fin non commerciale. Pas de version modifiée,
  pas de redistribution.</td></tr>
</tbody></table>`)}
  <p>Le serveur est la partie que chacun doit pouvoir faire tourner : héberger le sien est la
  vraie réponse à « pourquoi faire confiance à ce serveur ». Les applications sont publiées pour
  que leur chiffrement puisse être vérifié dans le code, pas pour être clonées sous un autre
  nom. Le fichier <a href="${ORG_URL}/blob/main/LICENSING.md">LICENSING.md</a> du dépôt, en
  anglais, fait foi.</p>`,
)}

${block(
  "build",
  "Compiler l'application soi-même",
  `
  <p>L'application sur votre téléphone vient d'un store, et rien ne relie une version de store
  aux sources : la compilation n'est pas encore reproductible. Si cela compte pour vous,
  compilez-la depuis le dépôt et utilisez cette version. Tout tourne dans
  <code>nix develop</code>, qui fixe chaque outil.</p>
  ${code(`git clone ${ORG_URL}
cd ${ORG_URL.split("/").pop()}
nix develop
open apps/apple/HQChat.xcodeproj     # schémas : HQChat (macOS), HQChat iOS
bash apps/apple/verify.sh            # toute la vérification Apple : compilations, suites, tests d'interface`)}`,
)}

${block(
  "self-host",
  "Héberger son propre serveur",
  `
  <p>Un serveur demande un seul fichier d'environnement : son domaine, sa région et ses tailles.
  Le workflow Deploy le compile, le provisionne à partir d'un compte vide, le publie et le
  vérifie. Aucun secret n'est enregistré dans le dépôt.</p>
  <p>L'application rejoint votre serveur depuis le réglage « home server » d'un profil, sans
  recompilation. Sur un serveur que vous hébergez, l'IA de @helper est désactivée sauf si vous
  lui donnez votre propre clé.</p>
  ${code(`core/hqchat-node/build.sh                                 # le cœur, sous la forme du module que charge le serveur
cd services && npm ci && npm run test:unit --workspaces   # les tests unitaires du serveur`)}
  <p class="more"><a href="${ORG_URL}/blob/main/docs/runbooks/deploy.md">la procédure de déploiement (en anglais)</a></p>`,
)}

${block(
  "contribute",
  "Participer",
  `
  <ul>
    <li><strong>Lisez-le.</strong> Un second regard sur le protocole est ce que ce projet peut
    recevoir de plus utile. La <a href="/protocol" hreflang="en">description du protocole</a>
    (en anglais) est le bon point de départ.</li>
    <li><strong>Signalez ce que vous trouvez.</strong> Les bugs vont dans les
    <a href="${ORG_URL}/issues">issues GitHub</a> ; les problèmes de sécurité dans un
    <a href="${ORG_URL}/security/advisories/new">avis de sécurité</a> privé.</li>
    <li><strong>Mettez une étoile au dépôt</strong> si vous voulez que d'autres le trouvent.</li>
  </ul>`,
)}${getBandFr()}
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
 * The product is Frncaa. Whenever the App Store listing carries another name
 * (APP_STORE_NAME), these pages bridge the two on first mention (LISTED_AS)
 * rather than silently renaming a product inside its own terms of service.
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

  <p>frncaa${LISTED_AS} is an end-to-end encrypted messenger. This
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
    <li><strong>Group membership</strong> — which groups you are in, who else is in them, who
        their admin is, and invitations not yet answered, stored so a group's messages reach its
        members. A group's name is not stored: it travels inside the encrypted messages. That
        an account was in a group is remembered for 30 days after it leaves, so that a report can
        still be filed, then deleted.</li>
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
    <li><strong>The "people online" line on the numbers page</strong> — a number and nothing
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
  account</em>. This removes your username, public key, friend connections, group memberships, push token,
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

  <p>By using frncaa${LISTED_AS} you agree to these terms.</p>

  <h2>who provides the service</h2>
  <p>frncaa is provided by ${PUBLISHER}, an individual, in France. See the
  <a href="/legal">legal notice</a>.</p>

  <h2>age</h2>
  <p>You must be at least 18 years old to use frncaa.</p>

  <h2>the service</h2>
  <p>frncaa provides end-to-end encrypted messaging, one-to-one and in groups. You are responsible for your device,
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

  <p>This agreement covers your use of frncaa${LISTED_AS}. You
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
  <p>Frncaa is a post-quantum, end-to-end encrypted messenger for iPhone and iPad. It began as
  a question: can one person build a whole messaging stack on post-quantum cryptography alone,
  from the KEM up: the handshake, the ratchet, the broker authorization, the infrastructure,
  the apps? It is now a real product that people use.</p>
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

# Not pages. Most of these are on hqchat.app, where the apps' server lives; that
# host answers /robots.txt with this file, so the rules are read for it too.
# /donate/checkout is POST-only and mints a Stripe session; the rest is the
# server's API. Crawling any of them costs someone money or produces a 405, and
# indexes nothing either way.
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
 * platforms on the front page (the French one for a button on a French page,
 * which asks with ?lang=fr). Temporary and never cached: the answer
 * depends on who asks, and the Android address changes when the Play listing opens.
 */
function downloadFor(request) {
  const french = new URL(request.url).searchParams.get("lang") === "fr";
  const to = { apple: DOWNLOAD_URL, android: "/android" }[deviceOf(request)] ?? (french ? "/fr#get" : "/#get");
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
  "/protocol",
  "/open-source",
  "/compare",
  "/faq",
  "/post-quantum-messaging",
  "/messenger-without-phone-number",
  "/signal-alternative",
  "/hqc",
  "/harvest-now-decrypt-later",
  "/crypto",
  "/download",
  "/privacy",
  "/terms",
  "/eula",
  "/legal",
  "/law-enforcement",
  "/support",
  "/numbers",
  "/assurance",
  "/about",
  "/changelog",
  "/press",
  "/fr",
  "/fr/securite",
  "/fr/open-source",
  "/fr/comparer",
  "/fr/faq",
  "/fr/messagerie-post-quantique",
  "/fr/messagerie-sans-numero-de-telephone",
  "/fr/don",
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
        return pageFor(request, homePage);
      case "/security":
        return page(securityPage);
      case "/protocol":
        return page(protocolPage);
      case "/open-source":
        return page(openSourcePage);
      case "/compare":
        return page(comparePage);
      case "/faq":
        return pageFor(request, faqPage);
      case "/post-quantum-messaging":
        return page(pqPage);
      case "/crypto":
        return movedTo("/protocol");
      case "/messenger-without-phone-number":
        return page(noNumberPage);
      case "/signal-alternative":
        return page(signalPage);
      case "/hqc":
        return page(hqcPage);
      case "/harvest-now-decrypt-later":
        return page(harvestPage);
      case "/fr":
        return pageFor(request, homePageFr);
      case "/fr/securite":
        return page(securityPageFr);
      case "/fr/open-source":
        return page(openSourcePageFr);
      case "/fr/comparer":
        return page(comparePageFr);
      case "/fr/faq":
        return pageFor(request, faqPageFr);
      case "/fr/messagerie-post-quantique":
        return page(pqPageFr);
      case "/fr/messagerie-sans-numero-de-telephone":
        return page(noNumberPageFr);
      case "/fr/don":
        return page(donatePageFr);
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
      case "/numbers":
        return page(numbersPage.replace(ONLINE_SLOT, onlineLine(await onlineNow(env))));
      case "/assurance":
        return page(assurancePage);
      case "/about":
        return page(aboutPage);
      case "/changelog":
        return page(changelogPage);
      case "/press":
        return page(pressPage);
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
 * asset store. FAVICON_SVG, FAVICON_ICO and TOUCH_ICON_PNG are the app icon's
 * mark, written here by scripts/app-icon.mjs: change the drawing there, never
 * these. The first two have nothing behind the mark, so a browser tab shows
 * through; the touch icon keeps the tile, which a phone's home screen needs.
 * OG_PNG is the 1200×630 social card: the home page's headline beside the
 * icon's mark. Draw it again when the headline changes, so a shared link
 * shows what the page says.
 */
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="9 9 42 42"><style>@media (prefers-color-scheme:dark){.c{fill:#eef0f3}}</style><rect x="29" y="12" width="5" height="5" fill="#0f7d49"/><rect x="37" y="14" width="5" height="5" fill="#0f7d49"/><rect x="44" y="21" width="5" height="5" fill="#0f7d49"/><rect x="46" y="29" width="5" height="5" fill="#0f7d49"/><rect x="44" y="37" width="5" height="5" fill="#0f7d49"/><rect x="37" y="44" width="5" height="5" fill="#0f7d49"/><rect x="29" y="46" width="5" height="5" fill="#0f7d49"/><rect x="21" y="44" width="5" height="5" fill="#0f7d49"/><rect x="14" y="37" width="5" height="5" fill="#0f7d49"/><rect x="12" y="29" width="5" height="5" fill="#0f7d49"/><rect x="14" y="21" width="5" height="5" fill="#0f7d49"/><rect x="21" y="14" width="5" height="5" fill="#0f7d49"/><rect x="25.5" y="25.5" width="12" height="12" fill="#0f7d49"/><rect x="27.5" y="10.5" width="5" height="5" class="c" fill="#070809"/><rect x="35.5" y="12.5" width="5" height="5" class="c" fill="#070809"/><rect x="42.5" y="19.5" width="5" height="5" class="c" fill="#070809"/><rect x="44.5" y="27.5" width="5" height="5" class="c" fill="#070809"/><rect x="42.5" y="35.5" width="5" height="5" class="c" fill="#070809"/><rect x="35.5" y="42.5" width="5" height="5" class="c" fill="#070809"/><rect x="27.5" y="44.5" width="5" height="5" class="c" fill="#070809"/><rect x="19.5" y="42.5" width="5" height="5" class="c" fill="#070809"/><rect x="12.5" y="35.5" width="5" height="5" class="c" fill="#070809"/><rect x="10.5" y="27.5" width="5" height="5" class="c" fill="#070809"/><rect x="12.5" y="19.5" width="5" height="5" class="c" fill="#070809"/><rect x="19.5" y="12.5" width="5" height="5" class="c" fill="#070809"/><rect x="24" y="24" width="12" height="12" fill="#1bd676"/></svg>`;

/**
 * The same mark as /favicon.svg at 16, 32 and 48 pixels, for what asks for /favicon.ico whatever the page says.
 * Its cells are one grey that reads on a light tab and on a dark one: this file cannot ask which it is on.
 */
const FAVICON_ICO =
  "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";

const TOUCH_ICON_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAABmJLR0QA/wD/AP+gvaeTAAADqklEQVR4nO3dsU7bUBiG4VBFgu69gFxDN8LSG+oGVwFbb6gLQV06dkbQsQNjB4S6oQjxAS728W/7eSaQkHJ09Cr+7djk4PDo4wqe82HsBVCXOIjEQSQOInEQiYNIHETiIBIHkTiIxEEkDiJxEImDSBxE4iASB5E4iMRBJA4icRCJg0gcROIgEgeROIjEQSQOInEQiYNoPfYCxrHdnhxvt2/846vdbre7HHQ9NS00juPt9vT07I1/fHFxvsw4HFaIxEEkDqKFzhydrLebo7Mvj7/+Pf8+2lLamlgc1c4yqq2nXxOLo9pZRrX19MvMQSQOInEQTWzm6KTaWUa19bzKOweROIjEQTTnmeMFV7vdxcX546/r7eaFP/7x+9fgCyppoXHsdpf716P250QeOawQiYNIHEQLnTmeqH89ahQTi6PaWUa19fTrYNJfANjpLKPB20O19byTmYNIHETiIJr2zMGgWp+tzPuO3K6K70brOOZ9R25XxXfDzEEkDiJxEJW+fD65O3IH1X43vHMQiYNIHETiIBIHkTiIxEEkDqLSF8He49PPr81e68/nb81eq6XWccz7jtyuiu9G6zg8h7iv+G6YOYhmO3O0tD7ZPP78cHP3cHs33lr6JI4e7M8K96trcfRj4Z/CP1FtN8wcROIgEgfRsDNH8ecyCiq1Y8PGUfy5jIJK7ZjDCpE4iMRBVOgKqadUuhp6x7xzEImDSBxE4iASB5E4iMRBJA4icRANe4W0+HMZBZXasWHjKP5cRkGldsxhhUgcROIgavqRvU/huxp3x7xzEImDSBxEvm9lTMV3w/etjKn4bhS6wbhf+/+na32yefk6NM8ycxCJg6j0YcWTLPva70bpOPrycHN3v7pu9lptXqiBZcRxO59/4taSmYNIHETiIBIHkTiIxEEkDiLftzKm4rtxcHj0sfFL7uv0XMbsL59X2w2HFSJxEImDaOSZg8om9qlstTtyq62nXxOLo9odudXW0y8zB5E4iMRBNLGZo5Nq9ydXW8+r5hzHC+Z9ltGXhcYx77OMvpg5iMRBJA6ihc4cnUzuLKMv3jmIxEEkDqKJzRzV7sittp5+TSyOUv83flVvPf1yWCESB5E4iCY2czxR7XpUtfW807Tj+G/zPsvoi0cTVqt6zyEWYeYgEgeROIjMHETeOYjEQSQOInEQiYNIHETiIBIHkTiIxEEkDiJxEImDSBxE4iASB5E4iMRBJA4icRCJg0gcROIgEgeROIjEQfQPXyRu1vnfdtgAAAAASUVORK5CYII=";

const OG_PNG =
  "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";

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
  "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";
const SHOT_CONVERSATION =
  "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";
const SHOT_CONTACT =
  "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";
