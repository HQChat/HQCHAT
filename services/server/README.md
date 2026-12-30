# hqchat server

The server half of [hqchat](https://github.com/LigneLibre/Frncaa), an
end-to-end encrypted messenger with a post-quantum handshake.

It never sees a message. It proves that a client holds a private key, keeps the
friend graph that decides which conversation topics a client is given, and lets
EMQX fan out ciphertext it has no key for.

Licensed **AGPL-3.0** ([LICENSE](./LICENSE)).

## Layout

| Path | What it is |
|---|---|
| `test/reference/protocol/` | the wire protocol shared by everything: identity, frames, the KEM double ratchet, the handshake proof, CONNECT proofs, hqn/1 Noise, topics |
| `src/server/` | the server (`npm run server`): auth and the EMQX authn hooks, the REST API, the push bridge and the broker watch, in one process on one port |
| `src/gateway/` | noise-gw (`npm run gateway`), the hqn/1 raw-TCP gateway in front of EMQX; `hide.ts` is the gateway's side of the hide carrier ([hqh/1](../../docs/architecture/hide-transport.md)), which no process starts yet |
| `test/reference/client/` | the reference TypeScript client: sign-in, the typed REST API, conversations, MQTT over WSS or hqn/1 |
| `src/sim/` | the sim node (`npm run sim`): about ten synthetic users that befriend, talk and echo through the public endpoints, and write an hourly health report to `sim_reports`; each runs the seeded client the bot runs ([`../common/src/seeded-client.ts`](../common/src/seeded-client.ts)) |
| `src/common/` | the server's configuration and listener; logging, scrubbing, Sentry, the core addon and the health monitor are in [`../common`](../common), shared with the bot |

The helper bot is not here: it is a client of the server, in [`../bot`](../bot) (`npm run bot` there).

EMQX (messaging, the static topic ACL, offline sessions) and Postgres run
beside it; `infra/` deploys all of it.

## Running it

```bash
npm ci
npm run typecheck && npm run test:unit
DATABASE_URL=postgres://… npm run migrate && npm run test:integration
bash test/scenarios/run-local.sh    # the full stack in Docker, then the functional scenarios
SCENARIOS=0 SHAPE=1 bash test/scenarios/run-local.sh    # the same stack, then what the wire gives away (test/shape)
```

The server needs `DATABASE_URL` pointing at a migrated database and the Rust
core's Node addon (`HQCHAT_NODE`, or `core/hqchat-node/build.sh` inside
`nix develop`), which carries the protocol, the hqn/1 gateway and the bot's
engine. `test/reference/` holds the TS protocol and client the server used to
run on, kept as an independent implementation for the differential fuzzers
and the scenarios.
Configuration is environment variables, with `FOO_FILE` naming a file to read
`FOO` from; there are no defaults pointing at anyone's deployment. Three
decide what the server believes: `AUTH_ORIGINS` (the origins a sign-in proof
may be bound to; unset, only the request's own), `TRUSTED_PROXY` (which
header carries the client address: `none`, `x-real-ip`, `cf-connecting-ip` or
`x-forwarded-for`; unset, none is believed) and `PGSSLROOTCERT` (the
database's CA; in production a remote database without it is a refusal to
start).

## How it fits together

- [Authentication](../../docs/architecture/auth-flow.md) — the KEM sign-in and the signed MQTT CONNECT
- [Messaging](../../docs/architecture/message-flow.md) — one message end to end, and what each hop can see
- [The protocol](../../docs/architecture/e2ee-protocol.md) — identity, prekeys, the ratchet, the frame
- [Transports and the broker](../../docs/architecture/transport.md) and [the topic policy](../../docs/architecture/emqx-acl.md)
- [Deployment](../../docs/runbooks/deploy.md) — one click from an empty account to a verified environment

Operator tools: `npm run reports` (the moderation queue) and `npm run check-push`
(why a device would or would not be woken); on a host they run as `hqcat-ops`.
`scripts/noise-gw-keys.ts` generates the gateway's `NOISE_KEYS`.

## Where this code lives

The server is developed in [one repository](https://github.com/LigneLibre/Frncaa)
with the Apple clients, the infrastructure and the runbooks, so it can be
deployed and not just read. Issues and pull requests are welcome there.

## Security

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md), and
[the root policy](../../SECURITY.md) for scope and what counts as serious.
