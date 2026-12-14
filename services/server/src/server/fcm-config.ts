import * as crypto from "node:crypto";

/** The one setting FCM needs: the Firebase service-account JSON (or `FCM_SERVICE_ACCOUNT_FILE`). */
export const FCM_SETTING = "FCM_SERVICE_ACCOUNT";

export type FcmEnv = Record<string, string | undefined>;

/** What the sender needs from the service account. */
export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKeyId: string | undefined;
  /** PEM, PKCS#8, RSA. */
  privateKey: string;
}

export type ParsedAccount = { ok: true; account: ServiceAccount } | { ok: false; problem: string };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * Reads a service-account JSON as Firebase downloads it. A problem is described
 * by shape, never by content: the file holds a private key.
 */
export function parseServiceAccount(raw: string | undefined): ParsedAccount {
  if (!raw?.trim()) return { ok: false, problem: `${FCM_SETTING} is empty` };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, problem: `${FCM_SETTING} is not JSON (the service-account file from the Firebase console)` };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return { ok: false, problem: `${FCM_SETTING} is not a JSON object` };
  }
  const o = json as Record<string, unknown>;
  if (o.type !== "service_account") {
    return {
      ok: false,
      problem: `${FCM_SETTING} is not a service account (its "type" must be "service_account", not a client secret or google-services.json)`,
    };
  }
  const missing = (["project_id", "client_email", "private_key"] as const).filter((k) => !text(o[k]));
  if (missing.length) return { ok: false, problem: `${FCM_SETTING} has no ${missing.join(", ")}` };

  const privateKey = text(o.private_key).replace(/\\n/g, "\n");
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey(privateKey);
  } catch {
    // Not passed on: OpenSSL's message can echo key material.
    return { ok: false, problem: `${FCM_SETTING}'s private_key does not load as a private key` };
  }
  if (key.asymmetricKeyType !== "rsa") {
    return { ok: false, problem: `${FCM_SETTING}'s private_key is not an RSA key, which RS256 needs` };
  }
  return {
    ok: true,
    account: {
      projectId: text(o.project_id),
      clientEmail: text(o.client_email),
      privateKeyId: text(o.private_key_id) || undefined,
      privateKey,
    },
  };
}

/** Whether FCM was meant to be configured. */
export function fcmIntended(env: FcmEnv): boolean {
  return !!env[FCM_SETTING]?.trim();
}

/** What stands between this configuration and an Android phone buzzing; empty when ready. */
export function fcmGaps(env: FcmEnv): string[] {
  if (!fcmIntended(env)) return [`${FCM_SETTING} (the Firebase service-account JSON)`];
  const parsed = parseServiceAccount(env[FCM_SETTING]);
  return parsed.ok ? [] : [parsed.problem];
}

/** One line describing whether Android pushes can be sent. */
export function fcmSummary(env: FcmEnv): string {
  const gaps = fcmGaps(env);
  if (gaps.length) {
    return fcmIntended(env)
      ? `FCM is INCOMPLETE (${gaps.join(", ")}); no Android device will be woken`
      : "FCM is not configured; no Android device will be woken";
  }
  const parsed = parseServiceAccount(env[FCM_SETTING]);
  return `FCM ready (project ${parsed.ok ? parsed.account.projectId : "?"})`;
}
