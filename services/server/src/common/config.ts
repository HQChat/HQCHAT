// Resolves the `*_FILE` convention before any module below reads the environment.
import "@hqchat/common/file-env";
import { apnsGaps, apnsIntended, apnsSummary } from "../server/apns-config";
import { clusterCa, isLocal } from "../server/db/ssl";
import { donationGaps, donationSummary, resolvePrices } from "../server/donations-config";
import { fcmGaps, fcmIntended, fcmSummary } from "../server/fcm-config";
import { TRUSTED_PROXY_MODES } from "../server/http";

/** Whether this deployment takes donations through Stripe. */
export const DONATIONS_ENABLED = /^(1|true|yes)$/i.test(process.env.DONATIONS_ENABLED || "");

export type ConfigNeed = "stripe" | "apns" | "fcm" | "proxy";

/**
 * Validates the configuration a service needs and exits with every problem
 * listed at once. Warnings (e.g. APNs not configured) are printed, not fatal.
 */
export function assertConfig(needs: ConfigNeed[] = []): void {
  const errors: string[] = [];
  const warnings: string[] = [];
  const required = (name: string, why: string) => {
    if (!process.env[name]?.trim()) errors.push(`${name} is required (${why}).`);
  };

  required("DATABASE_URL", "every service reads and writes Postgres");

  if (DONATIONS_ENABLED && needs.includes("stripe")) {
    required("STRIPE_SECRET_KEY", "DONATIONS_ENABLED=1");
    required("STRIPE_WEBHOOK_SECRET", "DONATIONS_ENABLED=1");
    required("PUBLIC_BASE_URL", "Stripe redirect URLs");
    const prices = resolvePrices(process.env);
    if (donationGaps(prices).length) warnings.push(donationSummary(prices));
  }

  if (needs.includes("apns") && apnsGaps(process.env).length) {
    warnings.push(
      apnsIntended(process.env)
        ? `APNs is partially configured, missing ${apnsGaps(process.env).join(", ")}`
        : apnsSummary(process.env),
    );
  }

  if (needs.includes("fcm") && fcmGaps(process.env).length) {
    warnings.push(
      fcmIntended(process.env)
        ? `FCM is partially configured: ${fcmGaps(process.env).join(", ")}`
        : fcmSummary(process.env),
    );
  }

  // Without it every request seems to come from the proxy, and each per-address
  // limit becomes one limit for everybody.
  const proxy = process.env.TRUSTED_PROXY?.trim().toLowerCase() || "";
  if (needs.includes("proxy") && process.env.NODE_ENV === "production" && !proxy) {
    errors.push("TRUSTED_PROXY is required in production (x-real-ip behind nginx; see src/server/http.ts).");
  }
  if (proxy && !(TRUSTED_PROXY_MODES as readonly string[]).includes(proxy)) {
    errors.push(`TRUSTED_PROXY is not one of ${TRUSTED_PROXY_MODES.join(", ")}.`);
  }

  // The sign-in proof binds the origin the client signed in at; only these are
  // accepted (src/server/auth.ts). Unset outside production: the Host header's.
  if (needs.includes("proxy") && process.env.NODE_ENV === "production" && !process.env.AUTH_ORIGINS?.trim()) {
    errors.push(
      "AUTH_ORIGINS is required in production: the origins clients sign in at (https://api.<domain>, the bot's).",
    );
  }

  // A remote database is reached only with its certificate and hostname
  // verified against the cluster CA (src/server/db/ssl.ts); in production a
  // missing CA is a refusal to start, said here rather than at the first query.
  const databaseUrl = process.env.DATABASE_URL || "";
  if (process.env.NODE_ENV === "production" && databaseUrl && !isLocal(databaseUrl)) {
    if (!clusterCa()) errors.push("PGSSLROOTCERT must name the cluster CA: a remote database is verified against it.");
    if (!/sslmode=verify-full/.test(databaseUrl)) warnings.push("DATABASE_URL does not request sslmode=verify-full.");
  }

  for (const w of warnings) console.warn(`config: ${w}`);
  if (errors.length) {
    console.error(`invalid configuration, refusing to start:\n  - ${errors.join("\n  - ")}`);
    process.exit(1);
  }
}
