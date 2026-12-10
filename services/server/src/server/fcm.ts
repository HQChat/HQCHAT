import * as crypto from "node:crypto";
import { logger } from "@hqchat/common/logger";
import { FCM_SETTING, fcmGaps, parseServiceAccount, type ServiceAccount } from "./fcm-config";

/** Why an Android push was or was not delivered. `no-fcm-config` and
 *  `bad-fcm-account` are deployment errors; `rejected`/`error` come from Google. */
export type FcmOutcome = "sent" | "no-fcm-config" | "bad-fcm-account" | "rejected" | "error";

/** Where the service-account JWT is exchanged. Fixed, whatever `token_uri` the file names:
 *  the JWT is a bearer credential for the account. */
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
/** The longest assertion lifetime Google accepts. */
const ASSERTION_LIFETIME_S = 3600;
/** An access token is replaced this long before Google says it ends. */
const REFRESH_MARGIN_S = 300;
/** A request with no answer by then is given up on, so a stalled Google cannot pile up wakes. */
const REQUEST_TIMEOUT_MS = 10_000;
/** Notifications with the same tag replace each other on the device, as APNs' collapse id does. */
const COLLAPSE_KEY = "new-message";

let cachedAccount: ServiceAccount | null | undefined;
let cachedAccess: { token: string; until: number } | null = null;

/** The service account, parsed once; null when it is unusable. */
function account(): ServiceAccount | null {
  if (cachedAccount !== undefined) return cachedAccount;
  const parsed = parseServiceAccount(process.env[FCM_SETTING]);
  cachedAccount = parsed.ok ? parsed.account : null;
  return cachedAccount;
}

/** The RS256 assertion Google exchanges for an access token. */
function assertion(acct: ServiceAccount, now: number): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = { alg: "RS256", typ: "JWT", ...(acct.privateKeyId ? { kid: acct.privateKeyId } : {}) };
  const claims = { iss: acct.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + ASSERTION_LIFETIME_S };
  const signingInput = `${b64(header)}.${b64(claims)}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(signingInput), acct.privateKey).toString("base64url");
  return `${signingInput}.${sig}`;
}

/** Google's reason for a refusal, by its codes only: the body can quote the registration token. */
function reason(body: unknown): string {
  const field = (o: unknown, k: string): unknown =>
    typeof o === "object" && o !== null ? (o as Record<string, unknown>)[k] : undefined;
  // OAuth answers `{ error: "invalid_grant" }`; FCM `{ error: { status, details: [{ errorCode }] } }`.
  const error = field(body, "error");
  const details = field(error, "details");
  const codes = [
    error,
    field(error, "status"),
    ...(Array.isArray(details) ? details.map((d) => field(d, "errorCode")) : []),
  ];
  return codes.filter((c): c is string => typeof c === "string" && /^[A-Z_a-z]+$/.test(c)).join(" ");
}

async function post(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; json: unknown } | null> {
  // A timer of our own, not AbortSignal.timeout: that one is unref'd, so a
  // request Google never answers would neither settle nor keep its wake alive.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: abort.signal });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      // An unreadable body leaves the status to speak.
    }
    return { status: res.status, json };
  } catch (e) {
    logger.error(`[fcm] ${new URL(url).host} unreachable: ${(e as Error).name}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** A live access token, minted when there is none or it is near its end. */
async function accessToken(acct: ServiceAccount): Promise<string | FcmOutcome> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccess && now < cachedAccess.until) return cachedAccess.token;

  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: assertion(acct, now),
  });
  const res = await post(TOKEN_URL, { "content-type": "application/x-www-form-urlencoded" }, form.toString());
  if (!res) return "rejected";
  const token = (res.json as { access_token?: unknown; expires_in?: unknown } | null)?.access_token;
  const lifetime = Number((res.json as { expires_in?: unknown } | null)?.expires_in) || ASSERTION_LIFETIME_S;
  if (res.status !== 200 || typeof token !== "string" || !token) {
    logger.error(`[fcm] token exchange ${res.status} ${reason(res.json)}`);
    return res.status === 400 || res.status === 401 ? "bad-fcm-account" : "rejected";
  }
  cachedAccess = { token, until: now + lifetime - REFRESH_MARGIN_S };
  return token;
}

/**
 * FCM HTTP v1 sender, configured by FCM_SERVICE_ACCOUNT. The wake is a
 * visible, content-free notification: Android shows it even when the app is
 * stopped, and the message still needs the unlock to read. Never throws.
 */
export const FcmService = {
  enabled(): boolean {
    return !!process.env[FCM_SETTING]?.trim();
  },

  /** Sends an alert to one registration token and reports the outcome. */
  async sendTo(token: string, title: string, body: string): Promise<FcmOutcome> {
    try {
      if (!this.enabled()) return "no-fcm-config";
      const acct = account();
      if (!acct) return "bad-fcm-account";
      const access = await accessToken(acct);
      if (access === "rejected" || access === "bad-fcm-account") return access;

      const message = {
        message: {
          token,
          notification: { title, body },
          android: { priority: "HIGH", collapse_key: COLLAPSE_KEY, notification: { tag: COLLAPSE_KEY } },
        },
      };
      const res = await post(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(acct.projectId)}/messages:send`,
        { authorization: `Bearer ${access}`, "content-type": "application/json" },
        JSON.stringify(message),
      );
      if (!res) return "rejected";
      if (res.status === 401) cachedAccess = null;
      if (res.status !== 200) {
        logger.error(`[fcm] ${res.status} ${reason(res.json)}`);
        return "rejected";
      }
      return "sent";
    } catch (e) {
      logger.error(`[fcm] send failed: ${(e as Error).name}`);
      return "error";
    }
  },

  /** What is missing or unusable before Android pushes can be sent; empty when ready. */
  gaps(): string[] {
    return fcmGaps(process.env);
  },
};
