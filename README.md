# hqChat

hqChat is a free, open-source messenger for private one-to-one conversations,
with post-quantum end-to-end encryption and no phone number. Every key exchange
is HQC-256, a post-quantum key-encapsulation mechanism that NIST selected for
standardisation in 2025. A KEM double ratchet with prekeys gives forward
secrecy, messages, photos and videos are sealed with AES-256-GCM, and the
server moves ciphertext it cannot read.

- The website: [hqchat.app](https://hqchat.app)
- The app, for iPhone and iPad: [hqChat on the App Store](https://apps.apple.com/app/hqchat/id6786412967).
  An Android app is coming to Google Play.
- How it protects a conversation, and where the protection stops:
  [hqchat.app/security](https://hqchat.app/security)
- What post-quantum messaging is, and which messengers have it:
  [hqchat.app/post-quantum-messaging](https://hqchat.app/post-quantum-messaging)

What it is not: the key agreement is HQC-256 alone, not a hybrid with a
classical algorithm; there has been no independent security audit; and there
are no group chats, calls or voice notes.

iOS, macOS and Android clients, one TypeScript server, EMQX for messaging,
Postgres for state, Cloudflare in front. One Rust core holds the protocol and
the client logic: the apps link it through uniffi, the server, the gateway and
the bot through napi. Text, photos and videos, presence, the friend graph,
reporting and blocking.

Free for every account: no paid tier, no subscription, no in-app purchase.
Donations are taken on the website, grant nothing and are bound to no account.
Everything is here: the apps, the server and the infrastructure. The server
and infrastructure are AGPL-3.0 and free to deploy; the apps are published to
be read and checked, not reused ([LICENSING.md](LICENSING.md)).

## How it fits together

```mermaid
flowchart LR
    App[iOS / macOS app] -->|HTTPS: sign-in, friends, prekeys| CF[Cloudflare] --> SRV[hqcat-server]
    App -->|MQTT over WSS| CF --> EMQX
    App -->|MQTT over hqn/1| GW[noise gateway] --> EMQX
    EMQX -->|CONNECT check| SRV
    SRV --> PG[(Postgres)]
    SRV -->|wake offline devices| APNs
```

REST for who you are and who you talk to; MQTT for the conversations. The
server sees the graph, topic names, sizes and timing, never plaintext.

- [Architecture overview](docs/architecture/overview.md)
- [Authentication](docs/architecture/auth-flow.md) · [A message end to end](docs/architecture/message-flow.md)
- [The encryption protocol](docs/architecture/e2ee-protocol.md) · [Transports and the broker](docs/architecture/transport.md) · [The hide carrier (specification)](docs/architecture/hide-transport.md) · [Topic policy](docs/architecture/emqx-acl.md)

## The repository

| Path | What lives there |
|---|---|
| `apps/apple/` | Xcode project: macOS and iOS targets over shared Swift sources, test slices, `verify.sh` |
| `apps/kotlin/` | the Android app, in Kotlin over the same Rust core |
| `apps/site/` | Cloudflare Worker: the website, the security and protocol write-up, legal pages, the donate page |
| `services/server/` | the server, the hqn/1 gateway and the reference TypeScript client |
| `services/bot/` | the helper bot: an ordinary account on the core, run beside the server and not part of it |
| `services/common/` | what the server and the bot share: the core addon and its client, logging, scrubbing, Sentry, the health monitor |
| `core/` | the Rust core: HQC, the protocol, the client engine, and its bindings for Node (the server, gateway and bot) and Swift (the apps); Kotlin bindings for the coming Android and desktop apps ([multiplatform](docs/architecture/multiplatform.md), [core wiring](docs/architecture/core-wiring.md)) |
| `native/hqc/` | the HQC-256 wrapper (C), built from a pinned upstream commit into the Rust core (every platform) and the standalone Nix package |
| `infra/environments/` | one JSON file per environment: domain, region, sizes, non-secret configuration |
| `infra/terraform/` | one environment from nothing: network, droplets, database, firewalls, DNS, the Worker |
| `infra/nixos/` | the hosts: NixOS modules per role, the disk image, the host agent, the two-VM stack test |
| `infra/emqx/` | the broker's configuration and ACL |
| `infra/scripts/` | the deploy steps |
| `.github/workflows/` | `ci.yml` and `scan.yml` (secrets, advisories) on every pull request, `codeql.yml`, `deploy.yml` (the one-click Deploy), `apple-release.yml` and `app-store.yml` (App Store uploads and releases), `android-release.yml` (Play uploads), `hqc-upstream.yml` |
| `docs/` | architecture, runbooks, product |

## Getting started

Everything below runs inside `nix develop`, which pins every tool.

**Apple apps** (Xcode 26+):

```bash
open apps/apple/HQChat.xcodeproj           # schemes: HQChat (macOS), HQChat iOS
bash apps/apple/tests/run.sh               # the Swift suites, no Xcode target needed
bash apps/apple/verify.sh                  # the full Apple gate: the core package, builds, suites, UI tests
```

`verify.sh` runs on a Mac, not in CI (macOS runners cost ten times a Linux one).

**Server** (Node 22):

```bash
core/hqchat-node/build.sh                                    # the core's Node addon the server loads
cd services && npm ci && npm run test:unit --workspaces
scripts/check.sh lint|unit|integration|scenarios|infra|core  # each CI layer, from the repo root
bash services/server/test/scenarios/run-local.sh             # the full stack locally (needs Docker)
```

**Deploying** is the **Deploy** workflow with an environment name. It builds,
provisions from an empty DigitalOcean account if needed, releases and verifies;
see the [deploy runbook](docs/runbooks/deploy.md). Your own server needs only
its own environment file; the app joins it from a profile's home-server
setting, no rebuild. No secret is committed.

## Where to look next

| If you are… | Start with |
|---|---|
| a **backend** engineer | [message flow](docs/architecture/message-flow.md) · [protocol](docs/architecture/e2ee-protocol.md) · [`services/server/README.md`](services/server/README.md) |
| an **Apple** engineer | [user journey](docs/product/user-journey.md) · [core wiring](docs/architecture/core-wiring.md) · `apps/apple/HQChat/Services/ChatStore.swift` |
| a **Rust** engineer | [`core/README.md`](core/README.md) · [core wiring](docs/architecture/core-wiring.md) · [multiplatform](docs/architecture/multiplatform.md) |
| a **designer** | [design system](docs/product/design-system.md) · [user journey](docs/product/user-journey.md) |
| **operations** | [deploy](docs/runbooks/deploy.md) · [debugging](docs/runbooks/debugging.md) · [moderation](docs/runbooks/moderation.md) · [account export](docs/runbooks/account-export.md) · [the helper's Anthropic key](docs/runbooks/anthropic-key.md) |
| **security** | [security policy](SECURITY.md) · [pentest scope](docs/pentest-scope.md) · [protocol](docs/architecture/e2ee-protocol.md) |

## Security

Compromising the server costs metadata and the graph, not plaintext; the
remaining risk is the device itself and the first key exchange with a new
contact. Report a vulnerability as [SECURITY.md](SECURITY.md) describes, not in
a public issue.

## Licence

The server, the Rust core, the infrastructure and everything outside
`apps/apple/` are [AGPL-3.0](LICENSE). The Apple apps are [PolyForm Strict 1.0.0](apps/apple/LICENSE.md):
readable, buildable for noncommercial use, not modifiable or redistributable.
See [LICENSING.md](LICENSING.md) and [TRADEMARK.md](TRADEMARK.md).
