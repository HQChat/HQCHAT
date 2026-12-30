import type { IncomingMessage, ServerResponse } from "node:http";
import { logger } from "@hqchat/common/logger";
import { DB } from "./db/api";
import { type DonationChoice, monthlyTiersAvailable, oneTimeAvailable, StripeService, tierCount } from "./stripe";

/**
 * Origin-served donation pages: /donate (fallback offer), /donate/checkout,
 * /donate/thanks, /donate/cancelled and /supporters. The marketing Worker
 * serves the main /donate page by exact path; everything else falls through to
 * here.
 */

function baseUrl(req: IncomingMessage): string {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL;
  const host = req.headers.host || "localhost";
  const proto = (req.headers["x-forwarded-proto"] as string) || "https";
  return `${proto}://${host}`;
}

/** HTML-escapes donor-supplied text. */
function esc(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}

/** What a page tells a search engine about itself. Left out, the page asks not to be indexed. */
interface Listing {
  /** The segment the prompt line shows, as on the site: hqchat:~/<seg>$ */
  seg: string;
  desc?: string;
  canonical?: string;
}

// The mark of the site's logo, the same drawing as in the site's header. Written by scripts/app-icon.mjs.
const LOGO_MARK =
  '<svg class="mark" viewBox="9 9 42 42" width="34" height="34" aria-hidden="true" focusable="false"><rect x="29" y="12" width="5" height="5" fill="#0f7d49"/><rect x="37" y="14" width="5" height="5" fill="#0f7d49"/><rect x="44" y="21" width="5" height="5" fill="#0f7d49"/><rect x="46" y="29" width="5" height="5" fill="#0f7d49"/><rect x="44" y="37" width="5" height="5" fill="#0f7d49"/><rect x="37" y="44" width="5" height="5" fill="#0f7d49"/><rect x="29" y="46" width="5" height="5" fill="#0f7d49"/><rect x="21" y="44" width="5" height="5" fill="#0f7d49"/><rect x="14" y="37" width="5" height="5" fill="#0f7d49"/><rect x="12" y="29" width="5" height="5" fill="#0f7d49"/><rect x="14" y="21" width="5" height="5" fill="#0f7d49"/><rect x="21" y="14" width="5" height="5" fill="#0f7d49"/><rect x="25.5" y="25.5" width="12" height="12" fill="#0f7d49"/><rect x="27.5" y="10.5" width="5" height="5" fill="#eef0f3"/><rect x="35.5" y="12.5" width="5" height="5" fill="#eef0f3"/><rect x="42.5" y="19.5" width="5" height="5" fill="#eef0f3"/><rect x="44.5" y="27.5" width="5" height="5" fill="#eef0f3"/><rect x="42.5" y="35.5" width="5" height="5" fill="#eef0f3"/><rect x="35.5" y="42.5" width="5" height="5" fill="#eef0f3"/><rect x="27.5" y="44.5" width="5" height="5" fill="#eef0f3"/><rect x="19.5" y="42.5" width="5" height="5" fill="#eef0f3"/><rect x="12.5" y="35.5" width="5" height="5" fill="#eef0f3"/><rect x="10.5" y="27.5" width="5" height="5" fill="#eef0f3"/><rect x="12.5" y="19.5" width="5" height="5" fill="#eef0f3"/><rect x="19.5" y="12.5" width="5" height="5" fill="#eef0f3"/><rect x="24" y="24" width="12" height="12" fill="#1bd676"/></svg>';

/**
 * The frame of every page this server writes, in the look of the site
 * (apps/site): its ground, its type, its header and its prompt line. The fonts
 * and the icon are the site's own files on this host. A server run without the
 * site in front of it gets system fonts and no icon, and is otherwise the same.
 */
function page(title: string, inner: string, listing: Listing = { seg: "donate" }): string {
  const head = listing.canonical
    ? `<meta name="description" content="${esc(listing.desc ?? "")}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${esc(listing.canonical)}">`
    : `<meta name="robots" content="noindex, follow">`;
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Frncaa</title>
${head}
<link rel="icon" href="/favicon.ico" sizes="32x32">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#070809">
<style>
  @font-face { font-family:"Inter"; src:url(/fonts/inter.woff2) format("woff2"); font-weight:100 900; font-display:swap; }
  @font-face { font-family:"JetBrains Mono"; src:url(/fonts/mono.woff2) format("woff2"); font-weight:100 800; font-display:swap; }
  * { box-sizing:border-box; }
  html { background:#08090c; -webkit-text-size-adjust:100%; }
  body { margin:0; min-height:100vh; background:#08090c; color:#c3c6cf; font-size:17px; line-height:1.65;
         font-family:"Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
         -webkit-font-smoothing:antialiased; }
  .bar, main, footer { max-width:760px; margin:0 auto; padding:0 28px; }
  .bar { padding-top:18px; padding-bottom:18px; display:flex; align-items:center; }
  .logo { display:flex; align-items:center; gap:12px; text-decoration:none; color:#fff;
          font-size:25px; font-weight:400; letter-spacing:-.025em; line-height:1; }
  .logo b { font-weight:700; }
  .logo .mark { display:block; flex:none; width:34px; height:34px; }
  .bar nav { margin-left:auto; display:flex; gap:20px; }
  .bar nav a, footer a { color:#a9abb6; text-decoration:none; font-size:15px; font-weight:500; }
  .bar nav a:hover, footer a:hover { color:#fff; }
  main { padding-top:72px; padding-bottom:72px; }
  .mono, .kicker, .muted, .names li, button { font-family:"JetBrains Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace; }
  .kicker { font-size:16px; font-weight:700; margin:0 0 22px; white-space:nowrap; color:#9092a0; }
  .kicker b { color:#1bd676; } .kicker i { font-style:normal; color:#a06bff; }
  h1 { color:#eef0f3; font-size:clamp(36px,6vw,54px); font-weight:800; letter-spacing:-.03em;
       line-height:1.05; margin:0 0 22px; text-transform:lowercase; text-wrap:balance; }
  p { margin:0 0 16px; max-width:58ch; }
  a { color:#1bd676; text-underline-offset:3px; }
  ol, ul { line-height:1.7; padding-left:20px; max-width:58ch; }
  .muted { color:#9092a0; font-size:13px; line-height:1.7; }
  .names { list-style:none; padding:0; margin:30px 0; max-width:none; border-top:1px solid rgba(255,255,255,.08); }
  .names li { padding:13px 0; border-bottom:1px solid rgba(255,255,255,.08); color:#eef0f3; font-size:15px; }
  .names li::before { content:""; display:inline-block; width:8px; height:8px; margin-right:14px; background:#16c46e; }
  button { display:block; width:100%; max-width:420px; min-height:48px; padding:0 18px; margin:12px 0 0; font-size:15px;
           font-weight:700; text-align:left; color:#06140c; background:#16c46e; border:1px solid #1bd676;
           border-radius:4px; cursor:pointer; }
  button:hover { background:#1bd676; }
  a:focus-visible, button:focus-visible { outline:2px solid #7fe6b0; outline-offset:3px; }
  footer { padding-top:26px; padding-bottom:48px; border-top:1px solid rgba(255,255,255,.08); display:flex; flex-wrap:wrap; gap:8px 22px; }
</style></head>
<body><header class="bar"><a class="logo" href="/" aria-label="Frncaa home">${LOGO_MARK}<span><b>frncaa</b></span></a>
<nav aria-label="main"><a href="/donate">donate</a><a href="/security">security</a></nav></header>
<main><p class="kicker" aria-hidden="true"><b>frncaa</b>:~/<i>${esc(listing.seg)}</i>$</p>
${inner}</main>
<footer><a href="/">frncaa.com</a><a href="/supporters">supporters</a><a href="/faq">questions</a><a href="/privacy">privacy</a><a href="/support">support</a></footer></body></html>`;
}

/**
 * Stripe Checkout's origin. It must be in the CSP `form-action`, which also
 * governs redirects: without it the browser silently drops the 302 to Stripe.
 */
export const CHECKOUT_ORIGIN = "https://checkout.stripe.com";

/**
 * No scripts, inline styles only, forms to self and Stripe Checkout. Fonts and
 * images from this host only: the site's two fonts and its icon.
 */
export const CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self'",
  `form-action 'self' ${CHECKOUT_ORIGIN}`,
  "base-uri 'none'",
].join("; ");

/** 503 page for a server with no prices configured. */
function unconfigured(res: ServerResponse) {
  return send(
    res,
    503,
    page(
      "Donations unavailable",
      `<h1>Donations are off right now</h1>
    <p>This server has no payment configured, so none of the buttons can take
       anything. That is our end, not yours — nothing was charged and there is
       nothing to retry.</p>
    <p class="muted">The app is free and entirely unaffected; a donation never
       changed anything about it.</p>`,
    ),
  );
}

function send(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

/**
 * "Not found", for a person. A browser that asked for a page gets one it can
 * read, with the way back; the apps and anything else that asked for data keep
 * the JSON answer. Returns whether it answered.
 */
export function notFoundPage(req: IncomingMessage, res: ServerResponse): boolean {
  const method = req.method ?? "GET";
  const accept = String(req.headers.accept ?? "");
  if ((method !== "GET" && method !== "HEAD") || !accept.includes("text/html")) return false;
  send(
    res,
    404,
    page(
      "Not found",
      `<h1>There is no page at this address</h1>
    <p>It may be mistyped, or the page may have moved.</p>
    <p><a href="/">Frncaa's front page</a> says what the app is. The
       <a href="/faq">questions and answers</a> and <a href="/support">support</a>
       cover most of the rest.</p>`,
      { seg: "404" },
    ),
  );
  return true;
}

/** A urlencoded form body of at most 4 KiB. */
async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 4096) throw new Error("form body too large");
    chunks.push(c as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** Pages with no inputs. */
const STATIC_PAGES: Record<string, [string, string]> = {
  "/donate/thanks": [
    "Thank you",
    `<h1>Thank you</h1>
    <p>That goes straight to the bill — servers, a database and a developer
       account.</p>
    <p>There is nothing to do next. You already had the whole app, and you
       still do; a donation does not change your account in any way.</p>
    <p class="muted">Stripe has emailed you a receipt. If you asked to be
       named, you will appear on the <a href="/supporters">supporters</a>
       page.</p>`,
  ],
  "/donate/cancelled": [
    "Cancelled",
    `<h1>Nothing was charged</h1>
    <p>No payment was taken. The app is free either way — come back whenever,
       or don't.</p>`,
  ],
};

async function supportersPage(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const supporters = await DB.listSupporters();
  const list =
    supporters.length === 0
      ? `<p class="muted">Nobody yet. This page is written by the people who
         choose to be on it — donating does not put you here unless you type a
         name at checkout.</p>`
      : `<ul class="names">${supporters.map((s) => `<li>${esc(s.name)}</li>`).join("")}</ul>`;
  send(
    res,
    200,
    page(
      "Supporters",
      `<h1>Supporters</h1>
    <p>People who funded the servers, and asked to be named.</p>
    ${list}
    <p class="muted">No account, email or payment is linked to any name here —
       the name is all this server keeps.</p>`,
      {
        seg: "supporters",
        desc: "The people who pay for Frncaa's servers and asked to be named. Frncaa is a free, open-source messenger; a donation buys nothing.",
        canonical: `${baseUrl(req)}/supporters`,
      },
    ),
  );
}

/** The fallback offer: one button per configured tier, plus a one-time gift. */
async function offerPage(res: ServerResponse): Promise<void> {
  if (!monthlyTiersAvailable() && !oneTimeAvailable()) return unconfigured(res);
  const tiers = monthlyTiersAvailable()
    ? (await StripeService.tierLabels())
        .map((t, i) => `<button type="submit" name="choice" value="tier${i}">${esc(t.label)}</button>`)
        .join("")
    : "";
  send(
    res,
    200,
    page(
      "Donate",
      `<h1>Support frncaa</h1>
    <p>The app is free and always will be. This pays for the servers it runs
       on — it buys you nothing, and everyone has every feature either way.</p>
    <form method="POST" action="/donate/checkout">
      ${tiers}
      ${oneTimeAvailable() ? `<button type="submit" name="choice" value="once">give once</button>` : ""}
    </form>
    <p class="muted">Not a registered charity and not tax-deductible. This is
       one person's project and one person's server bill.</p>`,
    ),
  );
}

/** `once`, or `tierN` indexing the configured monthly tiers; null when not offered here. */
function parseChoice(choice: string): DonationChoice | null {
  const tier = /^tier(\d{1,2})$/.exec(choice);
  const donation: DonationChoice = tier ? { kind: "monthly", index: Number(tier[1]) } : { kind: "once" };
  const known = donation.kind === "once" ? oneTimeAvailable() : donation.index < tierCount();
  return known ? donation : null;
}

/** Redirects to Stripe Checkout for the posted choice. */
async function startCheckout(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const choice = ((await readForm(req)).get("choice") || "once").trim();
  const donation = parseChoice(choice);
  if (!donation) {
    // Printable and bounded before it reaches the log.
    const shown = choice.replace(/[^\x20-\x7e]/g, "").slice(0, 32);
    // Nothing priced is the operator's fault (the Worker shows every button); anything else is the caller's.
    if (!monthlyTiersAvailable() && !oneTimeAvailable()) {
      logger.warn(
        `[donate] refused "${shown}" — nothing is priced on this server. ` +
          `Set STRIPE_DONATION_PRICE_IDS / STRIPE_DONATION_ONCE_PRICE_ID.`,
      );
      return unconfigured(res);
    }
    logger.debug(`[donate] unknown choice "${shown}"`);
    return send(
      res,
      400,
      page(
        "Unknown option",
        `<h1>That option is not available</h1>
    <p>Go back and pick one of the amounts shown.</p>`,
      ),
    );
  }

  const checkoutUrl = await StripeService.createCheckout(baseUrl(req), donation);
  if (!checkoutUrl.startsWith(`${CHECKOUT_ORIGIN}/`)) {
    logger.error(
      `[donate] checkout URL origin is not ${CHECKOUT_ORIGIN} — the CSP form-action ` +
        `will block this redirect and the button will do nothing. Got: ${new URL(checkoutUrl).origin}`,
    );
  }
  res.writeHead(302, { Location: checkoutUrl });
  res.end();
}

/** Handles /donate* and /supporters: GET renders a page, POST starts checkout. */
export async function handleDonate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  try {
    const fixed = STATIC_PAGES[path];
    if (fixed) return send(res, 200, page(...fixed));
    if (path === "/supporters") return await supportersPage(req, res);
    if (req.method !== "POST") return await offerPage(res);
    return await startCheckout(req, res);
  } catch (e) {
    logger.error("[donate] error:", (e as Error).message);
    if (res.headersSent) {
      res.end();
      return;
    }
    send(
      res,
      500,
      page(
        "Error",
        `<h1>Something went wrong</h1>
      <p>Please try again in a moment.</p>`,
      ),
    );
  }
}
