#!/usr/bin/env node
/**
 * Tells IndexNow that the site's pages changed, so Bing and the search engines
 * and assistants that read its index fetch them now instead of when they next
 * crawl. Run it after a deploy that changed what a page says:
 *
 *   node apps/site/scripts/indexnow.mjs          prints what would be sent
 *   node apps/site/scripts/indexnow.mjs --send   sends it
 *
 * The pages are the sitemap's, read from the Worker itself. The key is public:
 * IndexNow fetches https://hqchat.app/<key>.txt to check that the notice comes
 * from the site, so the script first checks that the Worker serves it there.
 * Nothing but the host, the key and the page addresses is sent.
 */
import worker from "../src/index.js";

const ORIGIN = "https://hqchat.app";
const KEY = "0dbb7afdbcc067fa4b9d9a0257768c40";
const ENDPOINT = "https://api.indexnow.org/indexnow";

const get = (path) => worker.fetch(new Request(`${ORIGIN}${path}`));

const served = await get(`/${KEY}.txt`);
if (served.status !== 200 || (await served.text()) !== KEY) {
  console.error(`the Worker does not serve the key at /${KEY}.txt; IndexNow would refuse the notice`);
  process.exit(1);
}

const sitemap = await (await get("/sitemap.xml")).text();
const urlList = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
const notice = { host: new URL(ORIGIN).host, key: KEY, keyLocation: `${ORIGIN}/${KEY}.txt`, urlList };

if (!process.argv.includes("--send")) {
  console.log(JSON.stringify(notice, null, 2));
  console.log("\nnot sent: run again with --send, after the deploy is live");
  process.exit(0);
}

const live = await fetch(notice.keyLocation);
if (!live.ok || (await live.text()).trim() !== KEY) {
  console.error(`${notice.keyLocation} is not live yet (${live.status}); deploy first`);
  process.exit(1);
}
const res = await fetch(ENDPOINT, {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify(notice),
});
console.log(`IndexNow answered ${res.status} for ${urlList.length} pages`);
process.exit(res.ok ? 0 : 1);
