# Environments

One JSON file per deployment environment. Nix (`flake.nix`) and Terraform
(`infra/terraform`) both read it, so a value lives in exactly one place.

| Field | Meaning |
|---|---|
| `name` | Environment name; prefixes droplets, tags, state key, channels and secret bundles. |
| `domain`, `siteDomains` | The origin's public hostname and extra names on the same vhost (Cloudflare-proxied). They carry the site Worker's exact-path routes: the site itself when no `cloudflare.siteZones` is set, otherwise forwards to the site's own domain. |
| `apiHost` | Optional. The hostname the apps call (`Deployment.swift` `serverHost`): proxied to the same origin and on its certificate, with no Worker route. |
| `hqnHost` | DNS-only hostname of the hqn/1 gateway (the broker's reserved IP). |
| `region`, `vpcRange` | DigitalOcean region and the environment's private network. |
| `sizes` | Droplet, database and EMQX volume sizes. `sim`, when present, adds the sim node at that droplet size (`docs/runbooks/sim.md`). |
| `cloudflare` | Account, zone, whether this environment deploys the site Worker and owns the zone-wide settings (TLS, DNSSEC, CAA). Optional: `siteZones` (zones that hold only the site, each with its `www.`; the first is the site's address and the others forward to it: the Worker answers every address in them, the names point at no server, and they get the same TLS, HSTS, DNSSEC and CAA; never the API's zone, which is refused), `caaIssuers` (default Let's Encrypt, Google Trust Services, SSL.com) `rateLimit` (edge rate-limiting rule; needs a plan that allows it) and `siteRedirects` (the site's pages asked for with a query string, a trailing slash or capitals are sent to the page; the deploy token needs Single Redirect: Edit). `originPulls` (`ask` or `require`, absent for off; only in the environment that owns the zone): the edge presents a certificate only this zone holds, signed by an authority Terraform keeps, and the origin asks for it. With `ask` nobody is turned away and the server's `[http]` journal line counts, by route, the requests that came without it; once a day of those lines shows none, `require` makes the origin refuse a connection without it. Turn it on in that order, one Deploy each. |
| `cache` | Public URL and bucket of the Nix binary cache, and the key closures are signed with. |
| `stateBucket` | R2 bucket holding Terraform state (`<name>/terraform.tfstate`). |
| `apns`, `sentryDsn` | Non-secret push and error-reporting configuration. `sentryDsn` is embedded in the server, gateway and bot units; Deploy warns when it (or the app's `Deployment.sentryDSN`) is empty. |
| `donations` | Stripe price ids, or `null` to run without donations. |
| `appStoreSales` | Optional. `keyId`, `issuerId`, `vendorNumber` and `start` (YYYY-MM-DD) of the Sales-role App Store Connect key `hqcat-ops usage` reads downloads with; its private key is the `ASC_SALES_KEY_P8` secret (`docs/runbooks/usage.md`). |
| `botAi` | Optional. `{ "dailyLimit": <n> }` turns on the helper's opt-in AI replies, at most `n` a day for everyone together; `null` or absent, they are off. Needs the `ANTHROPIC_API_KEY` secret first ([runbook](../../docs/runbooks/anthropic-key.md)). |
| `logs` | Optional. `{ "host": "<ingesting host>" }`: the Better Stack source every host ships its journal to, with the `LOG_INGEST_TOKEN` secret ([runbook](../../docs/runbooks/logs.md)); `null` or absent, logs stay on the hosts. |
| `adminSshSources` | Optional. The CIDRs the DigitalOcean firewall admits to the app and sim hosts' SSH (the broker's is reachable from the app host only). The `ADMIN_SSH_SOURCES` secret (comma-separated CIDRs) takes precedence and keeps a home address out of this public file. Without either, SSH is open to any address, rate-limited per source and key-only on the host. |

Secrets are not here. Each environment has a GitHub Environment of the same
name holding them; `infra/scripts/init-environment.sh <name>` lists, generates
and sets them.
