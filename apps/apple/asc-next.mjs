// The version and build number of the next iOS or macOS upload, read from App
// Store Connect so every upload is strictly above everything already there for
// that platform: above every TestFlight train and App Store version, and above
// every build number, whichever workflow or Mac uploaded them.
//
//   ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_P8=… node asc-next.mjs \
//     <bundle id> <IOS|MAC_OS> <project MARKETING_VERSION> <project CURRENT_PROJECT_VERSION> [requested version]
//
// Prints "<version> <build>". Without a requested version, the patch of the
// highest version goes up by one, unless the project already names a higher
// one. A requested version must be higher than every version in App Store
// Connect, with one exception: it may be the highest one when that is an App
// Store version still open, created by hand to prepare the release and waiting
// for its build. The build number is one above the highest build of any
// version.
import { createPrivateKey, sign } from "node:crypto";
import { pathToFileURL } from "node:url";

export const API = "https://api.appstoreconnect.apple.com";

/** Version strings as App Store Connect takes them: one to three integers. */
export function parseVersion(v) {
  const s = String(v ?? "").trim();
  if (!/^\d+(\.\d+){0,2}$/.test(s)) return null;
  const parts = s.split(".").map(Number);
  while (parts.length < 3) parts.push(0);
  return parts;
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function highest(versions) {
  return versions.filter((v) => parseVersion(v)).sort(compareVersions).at(-1) ?? null;
}

/**
 * States in which an App Store version still takes a new build. One that is
 * with Apple (waiting for review, in review) or has gone out takes none.
 */
const OPEN_STATES = new Set([
  "PREPARE_FOR_SUBMISSION",
  "READY_FOR_REVIEW",
  "DEVELOPER_REJECTED",
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
]);

/** The version strings of the App Store versions that still take a build. */
export function openVersions(storeVersions) {
  return storeVersions
    .filter((v) => OPEN_STATES.has(v?.attributes?.appVersionState ?? v?.attributes?.appStoreState))
    .map((v) => v.attributes.versionString);
}

export function nextVersion({ existing, open = [], project, requested }) {
  const top = highest(existing);
  if (requested) {
    if (!parseVersion(requested)) throw new Error(`"${requested}" is not a version (1 to 3 integers, e.g. 3.1.0)`);
    const order = top ? compareVersions(requested, top) : 1;
    const waiting = order === 0 && open.some((v) => parseVersion(v) && compareVersions(v, top) === 0);
    if (order < 0 || (order === 0 && !waiting)) {
      const why = order === 0 ? `; ${top} is not an open App Store version, so it takes no more builds` : "";
      throw new Error(`version ${requested} must be higher than ${top}, the highest in App Store Connect${why}`);
    }
    return parseVersion(requested).join(".");
  }
  if (!top) return parseVersion(project)?.join(".") ?? "1.0.0";
  if (parseVersion(project) && compareVersions(project, top) > 0) return parseVersion(project).join(".");
  const [major, minor, patch] = parseVersion(top);
  return `${major}.${minor}.${patch + 1}`;
}

/** Build numbers may be dotted ("45.1"); the leading integer orders them. */
export function nextBuild({ existing, project }) {
  const lead = (b) => Number.parseInt(String(b), 10);
  const numbers = [...existing, project].map(lead).filter(Number.isFinite);
  return Math.max(0, ...numbers) + 1;
}

export function token({ keyId, issuerId, p8 }) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({
    iss: issuerId,
    iat: now,
    exp: now + 15 * 60,
    aud: "appstoreconnect-v1",
  })}`;
  const key = createPrivateKey(p8.includes("BEGIN") ? p8 : `-----BEGIN PRIVATE KEY-----\n${p8}\n-----END PRIVATE KEY-----\n`);
  const sig = sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" });
  return `${body}.${sig.toString("base64url")}`;
}

export async function getAll(jwt, path) {
  const out = [];
  for (let url = `${API}${path}`; url; ) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${jwt}` } });
    if (!res.ok) throw new Error(`App Store Connect ${res.status} on ${new URL(url).pathname}: ${await res.text()}`);
    const page = await res.json();
    out.push(...page.data);
    url = page.links?.next;
  }
  return out;
}

async function main([bundleId, platform, projectVersion, projectBuild, requested]) {
  const { ASC_KEY_ID: keyId, ASC_ISSUER_ID: issuerId, ASC_KEY_P8: p8 } = process.env;
  if (!keyId || !issuerId || !p8 || !bundleId || !["IOS", "MAC_OS"].includes(platform)) {
    throw new Error("usage: ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_P8=… node asc-next.mjs <bundle id> <IOS|MAC_OS> <version> <build> [requested]");
  }
  const jwt = token({ keyId, issuerId, p8 });
  const apps = await getAll(jwt, `/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=bundleId`);
  const app = apps.find((a) => a.attributes.bundleId === bundleId);
  if (!app) throw new Error(`no app with bundle id ${bundleId} in App Store Connect`);

  const [trains, storeVersions, builds] = await Promise.all([
    getAll(jwt, `/v1/preReleaseVersions?filter[app]=${app.id}&filter[platform]=${platform}&fields[preReleaseVersions]=version&limit=200`),
    getAll(jwt, `/v1/apps/${app.id}/appStoreVersions?filter[platform]=${platform}&fields[appStoreVersions]=versionString,appVersionState,appStoreState&limit=200`),
    getAll(jwt, `/v1/builds?filter[app]=${app.id}&filter[preReleaseVersion.platform]=${platform}&fields[builds]=version&limit=200`),
  ]);
  const version = nextVersion({
    existing: [...trains.map((t) => t.attributes.version), ...storeVersions.map((v) => v.attributes.versionString)],
    open: openVersions(storeVersions),
    project: projectVersion,
    requested: requested || undefined,
  });
  const build = nextBuild({ existing: builds.map((b) => b.attributes.version), project: projectBuild });
  console.log(`${version} ${build}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
