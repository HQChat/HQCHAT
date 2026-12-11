# hqn/1, the post-quantum Noise transport (`hqn.pv`, `hqn_weak.pv`)

Symbolic models of `Noise_pqNK_25519+HQC256_ChaChaPoly_SHA256`
([`transport.md`](../../docs/architecture/transport.md), "hqn/1"), written from
`core/hqchat-protocol/src/noise.rs`, the gateway in
`services/server/src/gateway/` and the pin check in
`core/hqchat-engine/src/net.rs`. The general notes on ProVerif and on the KEM
are in [`README.md`](README.md).

```bash
nix shell --inputs-from . nixpkgs#proverif -c formal/proverif/run.sh hqn hqn_weak
```

`hqn` takes several minutes (about 20 on a busy machine); `hqn_weak` under one.

The gateway is the operator's own, so the operator reads the MQTT stream by
construction. These properties are against everyone else on the path: the
network (N), the server acting as network (SV: a CDN, an ISP, the TLS edge
that carries `/auth/transport`), a later or earlier leak of the gateway's
static keys (D), and a break of X25519 (Q).

## Files

| File | Holds |
|---|---|
| `lib/noise.pvl` | X25519 as Diffie-Hellman, the Q switch, ChaCha20-Poly1305, the two-output HKDF, MixHash |
| `lib/hqn.pvl` | The client and the gateway, line by line from `noise.rs`, and their events |
| `hqn.pv` | The protocol with pinned keys, under every leak and under Q |
| `hqn_weak.pv` | No pins; and a copy without the version and key id in the prologue |

## Compromise

| Event | Meaning |
|---|---|
| `LeakSX0`, `LeakSQ0` | The gateway's X25519 or HQC static secret, while sessions run |
| `Q0` | X25519 broken while sessions run: the secret of every X25519 key, static and ephemeral |
| `LeakSX1`, `LeakSQ1`, `Q1` | The same, after every session ended (phase 1) |

## Results (`hqn.pv`)

**Bold** marks a result that must be an attack.

| # | Property | Result |
|---|---|---|
| H1 | What a pinned client sends in frames is read only with (the HQC static and a break of X25519, each at any time) or (both statics while the session runs) | true |
| H2 | What the gateway sends back to that client (msg2's payload, frames) is read only with the HQC static and a break of X25519 | true |
| H3 | msg1's payload (the CONNECT) is read only with the HQC static and one of the X25519 static or a break of X25519 | true |
| H4 | **msg1's payload has no forward secrecy**: both statics, leaked afterwards, open it (documented) | **false** |
| H5 | **The bound of the hybrid**: the HQC static and a break of X25519, both afterwards, open recorded frames | **false** |
| H6 | Gateway authentication, injective, with agreement on version, key id, transcript and both keys, unless the attacker held the HQC static and (the X25519 static or a break of X25519) beforehand | true |
| H7 | **The bound of H6**: with both statics, the attacker answers as the gateway | **false** |
| H8 | msg2's payload and every frame from the gateway are authentic and in order | true (2) |
| H9 | Under an honest client's ephemeral, the gateway opens only the CONNECT that client sealed, unless the attacker has the X25519 static or a break of X25519 | true |
| H10 | **msg1 is replayable**: the injective form of H9 fails (documented; the gateway's memory, below) | **false** |
| H13 | Downgrade: two ends with the same transport keys agree on version, key id and transcript, unless both primitives broke while the session ran | true |

How the brief's queries map: secrecy against N is H1–H3 with no event; the
hybrid is H1–H3 with `Q0`/`Q1` alone, or `LeakSQ*` alone; forward secrecy is
H1 and H2 with `LeakSX1` and `LeakSQ1`; authentication is H6; downgrade is H6
and H13.

## Results (`hqn_weak.pv`)

| # | Property | Result |
|---|---|---|
| W1 | **No pins: the edge serves its own keys and reads the CONNECT and every frame** (documented: "only as good as that TLS") | **false** (2) |
| W2 | No pins, genuine keys served: what the gateway sends back stays secret | true |
| W3 | **Without version and key id in the prologue, the two ends complete with the same keys and different versions or ids.** Not the protocol: it shows H13 is not vacuous | **false** |

## Modelling choices that matter

- **Q reveals secrets, it is not a destructor.** Every process that draws an
  X25519 secret hands it to whoever holds the private token `qk`, which the
  attacker gets at `Q0` or `Q1`. This is the discrete logarithm on every
  honest key. The destructor `qdlog(qk, exp(g, x)) = x` says the same and does
  not terminate.
- **The gateway's ephemeral is drawn before its input and published at once.**
  msg2 sends it in the clear anyway. Otherwise each ephemeral exists only
  after some msg1, and gateway sessions chain without end.
- **The gateway's input is `[precise]`, and its plaintexts are drawn after it.**
  Without that, ProVerif lets one gateway session answer two different msg1,
  which gives false attacks on H2 and H13.
- **The gateway takes any version byte and any key id**, and answers with its
  one key pair. The code takes version 1 and an id it holds
  (`gateway.ts:185`). The model allows more, so H6 and H13 rest on the
  prologue alone.
- **"Sent back to an honest client" means the session that opened that
  client's CONNECT**, not any session under its ephemeral. With the X25519
  static, an attacker swaps the KEM ciphertext under a client's ephemeral: that
  session is the attacker's own, and the client never completes it (H9 states
  the condition).

## Assumptions and what is not covered

- **Diffie-Hellman is the usual symbolic one**: one generator, commuting
  exponents. No low-order points (the code refuses the all-zero output,
  `noise.rs:93`), no key equivalence.
- **The KEM is ideal** (`README.md`, "Why the ideal KEM is faithful").
- **The replay memory is not modelled** (H10). The gateway refuses a client
  ephemeral seen in the last two minutes (`admission.ts:70`). It is state, and
  bounded: 200,000 entries, oldest dropped first, so it holds only while fewer
  than that many handshakes start in two minutes. The CONNECT inside is a
  single-use, timestamped proof (`access.pv`; the spent nonce is brief F2).
- **The client is anonymous here.** Who it is comes from the CONNECT proof
  (`access.pv`).
- **Nonce exhaustion, frame lengths, the 65535-byte limit, the admission
  bounds and the byte codecs** are not symbolic properties.
- **Ephemeral secrets leak only through Q.** A device compromise of the client
  during a session is not claimed.
- **Key rotation with two different pairs** is not modelled: one pair, any id.
