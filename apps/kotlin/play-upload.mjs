// Uploads the Android release bundle to Google Play through the Play Developer
// API, with no third-party action holding the service account.
//
//   PLAY_SERVICE_ACCOUNT='<JSON key>' node play-upload.mjs next <package>
//     Prints the next version code: one above every bundle Play holds.
//   PLAY_SERVICE_ACCOUNT='<JSON key>' node play-upload.mjs upload <package> <track> <draft|completed> <aab> <mapping.txt> <version code>
//     One edit: the bundle, its R8 mapping, the track's release, commit.
//   PLAY_SERVICE_ACCOUNT='<JSON key>' node play-upload.mjs title <package> <title>
//     One edit: the store listing's title, in every language that has another.
//
// Only the internal track is uploaded to; closed testing and production are
// promoted in the Play Console, where managed publishing holds them for the
// joint launch. Any refused step abandons the edit, so nothing half-done is
// left in Play.
import { createHash, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const API = "https://androidpublisher.googleapis.com/androidpublisher/v3";
export const UPLOAD_API = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3";
export const TOKEN_URI = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const TRACKS = ["internal"];
const STATUSES = ["draft", "completed"];

/** The fields of a JSON service-account key this script uses. */
export function serviceAccount(json) {
  if (!json) throw new Error("PLAY_SERVICE_ACCOUNT is empty: give it the service account's JSON key");
  let key;
  try {
    key = JSON.parse(json);
  } catch {
    throw new Error("PLAY_SERVICE_ACCOUNT is not JSON: give it the service account's JSON key");
  }
  // Errors name fields, never their values: CI logs them.
  if (key?.type !== "service_account") throw new Error("PLAY_SERVICE_ACCOUNT is not a service account key");
  for (const field of ["client_email", "private_key"]) {
    if (typeof key[field] !== "string" || !key[field]) throw new Error(`PLAY_SERVICE_ACCOUNT has no ${field}`);
  }
  // The signed assertion is a credential for an hour: it goes to Google only.
  if (key.token_uri !== undefined && key.token_uri !== TOKEN_URI) {
    throw new Error(`PLAY_SERVICE_ACCOUNT's token_uri is not ${TOKEN_URI}`);
  }
  return { clientEmail: key.client_email, privateKey: key.private_key };
}

/** The JWT exchanged for an access token (RFC 7523), valid one hour. */
export function assertion({ clientEmail, privateKey, now = Math.floor(Date.now() / 1000) }) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: clientEmail,
    scope: SCOPE,
    aud: TOKEN_URI,
    iat: now,
    exp: now + 3600,
  })}`;
  return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
}

export async function accessToken(sa, fetch = globalThis.fetch) {
  const res = await fetch(TOKEN_URI, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: assertion(sa),
    }).toString(),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Google token endpoint ${res.status}: ${text}`);
  const token = JSON.parse(text).access_token;
  if (typeof token !== "string" || !token) throw new Error("Google token endpoint answered without an access token");
  return token;
}

export function nextVersionCode(bundles) {
  return Math.max(0, ...bundles.map((b) => Number(b.versionCode)).filter(Number.isSafeInteger)) + 1;
}

export function releaseBody(track, versionCode, status) {
  if (!TRACKS.includes(track)) throw new Error(`track "${track}": only ${TRACKS.join(", ")} is uploaded to; promote in the Play Console`);
  if (!STATUSES.includes(status)) throw new Error(`status "${status}" is not one of ${STATUSES.join(", ")}`);
  return { track, releases: [{ versionCodes: [String(versionCode)], status }] };
}

async function call(fetch, token, method, url, { json, bytes } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let body;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (bytes !== undefined) {
    headers["Content-Type"] = "application/octet-stream";
    body = bytes;
  }
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  if (!res.ok) throw new Error(`Play ${res.status} on ${method} ${new URL(url).pathname}: ${text}`);
  return text ? JSON.parse(text) : {};
}

/** Runs `work` in a new edit; an edit that is not committed is abandoned. */
async function inEdit({ fetch, token, packageName }, work) {
  const edits = `${API}/applications/${encodeURIComponent(packageName)}/edits`;
  const { id } = await call(fetch, token, "POST", edits);
  if (typeof id !== "string" || !id) throw new Error("Play opened an edit without an id");
  try {
    return await work(id, `${edits}/${id}`, `${UPLOAD_API}/applications/${encodeURIComponent(packageName)}/edits/${id}`);
  } catch (err) {
    try {
      await call(fetch, token, "DELETE", `${edits}/${id}`);
    } catch (abandon) {
      throw new Error(`${err.message}\n(and edit ${id} was not abandoned: ${abandon.message})`);
    }
    throw err;
  }
}

export function versionCodeAfter({ fetch = globalThis.fetch, token, packageName }) {
  return inEdit({ fetch, token, packageName }, async (_id, edit) => {
    const { bundles = [] } = await call(fetch, token, "GET", `${edit}/bundles`);
    const next = nextVersionCode(bundles);
    await call(fetch, token, "DELETE", edit);
    return next;
  });
}

export function publish({ fetch = globalThis.fetch, token, packageName, track, status, aab, mapping, versionCode }) {
  const release = releaseBody(track, versionCode, status);
  const sha256 = createHash("sha256").update(aab).digest("hex");
  return inEdit({ fetch, token, packageName }, async (id, edit, upload) => {
    const bundle = await call(fetch, token, "POST", `${upload}/bundles?uploadType=media`, { bytes: aab });
    if (bundle.sha256 !== sha256) throw new Error(`Play stored the bundle with sha256 ${bundle.sha256}, not ${sha256}`);
    if (Number(bundle.versionCode) !== versionCode) {
      throw new Error(`Play read version code ${bundle.versionCode}, expected ${versionCode}`);
    }
    await call(fetch, token, "POST", `${upload}/deobfuscationFiles/${versionCode}/proguard?uploadType=media`, { bytes: mapping });
    await call(fetch, token, "PUT", `${edit}/tracks/${track}`, { json: release });
    await call(fetch, token, "POST", `${edit}:commit`);
    return id;
  });
}

/**
 * Gives the store listing `title` in every language that has another, and
 * returns those languages. The title alone is sent: descriptions stay as they
 * are in the Play Console. A listing that already has it costs no edit.
 */
export function retitle({ fetch = globalThis.fetch, token, packageName, title }) {
  if (typeof title !== "string" || !title.trim() || title.trim() !== title || title.length > 30) {
    throw new Error("a Play title is 1 to 30 characters, with no space at either end");
  }
  return inEdit({ fetch, token, packageName }, async (_id, edit) => {
    const { listings = [] } = await call(fetch, token, "GET", `${edit}/listings`);
    if (!listings.length) throw new Error("the app has no store listing yet: write it in the Play Console first");
    const stale = listings.filter((l) => l.title !== title).map((l) => l.language);
    if (!stale.length) {
      await call(fetch, token, "DELETE", edit);
      return stale;
    }
    for (const language of stale) {
      await call(fetch, token, "PATCH", `${edit}/listings/${encodeURIComponent(language)}`, { json: { language, title } });
    }
    await call(fetch, token, "POST", `${edit}:commit`);
    return stale;
  });
}

const USAGE = `usage: PLAY_SERVICE_ACCOUNT=… node play-upload.mjs next <package>
       PLAY_SERVICE_ACCOUNT=… node play-upload.mjs upload <package> <track> <draft|completed> <aab> <mapping.txt> <version code>
       PLAY_SERVICE_ACCOUNT=… node play-upload.mjs title <package> <title>`;

async function main([command, packageName, ...rest]) {
  if (!packageName || !["next", "upload", "title"].includes(command)) throw new Error(USAGE);
  const token = await accessToken(serviceAccount(process.env.PLAY_SERVICE_ACCOUNT));
  if (command === "next") {
    console.log(await versionCodeAfter({ token, packageName }));
    return;
  }
  if (command === "title") {
    const changed = await retitle({ token, packageName, title: rest[0] });
    console.log(changed.length ? `the listing is now titled ${rest[0]} in ${changed.join(", ")}` : `the listing is already titled ${rest[0]}`);
    return;
  }
  const [track, status, aabPath, mappingPath, code] = rest;
  const versionCode = Number(code);
  if (!aabPath || !mappingPath || !Number.isSafeInteger(versionCode) || versionCode < 1) throw new Error(USAGE);
  const [aab, mapping] = await Promise.all([readFile(aabPath), readFile(mappingPath)]);
  const edit = await publish({ token, packageName, track, status, aab, mapping, versionCode });
  console.log(`version code ${versionCode} is on the ${track} track (${status}), edit ${edit}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
