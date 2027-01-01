# The hide carrier: hqh/1

**Status: a specification, written before the code. The framing (the
opening's bodies, chunks, the replay window, records) is in
`core/hqchat-protocol/src/hide.rs`, the stream that rides it in
`hide_stream.rs`, and the two ends of a session (the opening, a request, an
answer) in `hide_ends.rs`. The gateway's side of the exchange (the session
table, the broker's stream, held answers, the bounds below) is in
`services/server/src/gateway/hide.ts`, and `hqcat-noise-gw` runs it where an
environment names a path for it ([below](#in-a-deployment)). The engine
speaks the carrier in hide mode (`core/hqchat-engine/src/hide_link.rs`,
[below](#the-engine-in-hide-mode)) and decides every request by the profile's
sending rule (`hide_sender.rs`, `hide_profile.rs`,
[below](#the-sending-rule)); the Apple and Kotlin shells post its bodies
([below](#the-shells)). The mode is offered by no build yet: its traffic has
been measured on paper and on a local stack, not through the CDN and not on
a phone.** The last section lists the choices it makes that are still open
to change, and what the mode does not hide.

Hide mode is one of the two modes a person can choose (the other is speed,
[hqn/1](transport.md)). In hide mode the app's traffic is ordinary HTTPS
requests to a zone behind the CDN, made by the platform's own networking
(`URLSession`, OkHttp). How many requests go out, how large each body is and
when it leaves are decided by a sending rule and a profile, never by what the
person does.

Most of this document specifies the carrier: how one MQTT byte stream
crosses request and response bodies, in any order, with filler. The carrier
does not say how large a body is or when it is sent. It gives the sending
rule the two things it needs: any body can be made any size, and the two
sides never guess what is real. The rule itself, and the profile it draws
from, are described [further down](#the-sending-rule).

## Who sees what

| Party | Sees |
|---|---|
| A viewer of the network | TLS to the CDN's addresses, with ECH; the size and time of records |
| The CDN and nginx | `POST` requests to one path with bodies of random-looking bytes, a session id, the client address, timing. No topic, no login, no user id |
| The gateway (`hqcat-noise-gw`) | The MQTT stream, as on hqn/1; for a file, its URL at the media domain and its sealed bytes passing through |
| The media domain | A file's PUT or GET from the gateway's address, never from the client's |

The stream inside is the one hqn/1 carries: MQTT 3.1.1 to EMQX's `gw`
listener, with the same CONNECT proof.

## The exchange

One URL, `POST https://<api host><path>`. `GET /auth/transport` names the
path and the session's bounds (`hide: { path, idle, window, hold, body }`,
with `files: true` when the gateway carries files, see "Files");
the gateway's keys are the ones it serves for hqn/1, and a build's key pins
apply to them the same way. An answer with no `hide`, or with `hide: null`,
is a server with no carrier: that switches it off without a release.

A request carries `content-type: application/octet-stream` and whatever the
platform's stack adds; no cookie and no authorization header. An answer is
`200` with `content-type: application/octet-stream` and
`cache-control: no-store`.

Any number of requests may be in flight at once. They may arrive, and be
answered, in any order.

All integers are big-endian. `tail` is any bytes after the last thing that
parses: it is ignored, it must be random, and it exists so that a body can be
made exactly the size the sending rule drew.

## Opening a session

```
request   version (1) | key id (1) | u16 length | msg1 | tail
answer    u16 length | msg2 | chunks | tail
```

The handshake is hqn/1's: `Noise_pqNK_25519+HQC256_ChaChaPoly_SHA256`, the
client anonymous at this layer. `version` is 1. Version and key id are bound
into the prologue, which is `hqchat-hide/1`: a first message made for one
carrier does not open on the other.

- **msg1 payload:** `want (u32) | CONNECT`. `want` is the size in bytes of the
  answer's body. The CONNECT is the MQTT CONNECT, 4 KiB at most.
- **msg2 payload:** `session id (16 random bytes)`.

After msg2 both sides hold the two keys of the Noise split, one for each
direction. The answer's chunks may already carry the broker's CONNACK: the
gateway waits up to a second for the broker's first bytes before it answers,
and answers without them after that.

An opening whose answer never arrives is not retried as it is: the client
opens another session. The gateway forgets a session that receives no request
within 30 seconds of its opening.

## Session requests

```
request   session id (16) | chunks | tail
answer    chunks | tail
```

A body whose first 16 bytes are a live session id is a session request; any
other body is read as an opening.

### Chunks

```
n (u64) | length (u24) | ciphertext (length bytes, tag included)
```

A chunk is sealed with ChaCha20-Poly1305 under the key of its direction. The
nonce is `n`, built as Noise builds a nonce from a counter. The associated
data is the session id and the chunk's 11 header bytes.

`n` starts at 0 in each direction and grows by one with every chunk sealed.
It is never used twice: bytes that are sent again are sealed again, under a
new `n`. Chunks are sent with explicit numbers because requests arrive in any
order, which Noise's implicit counter does not allow.

The receiver keeps the highest `n` it has opened and remembers, for the
4096 numbers that end there, which ones it has opened. A chunk below those,
or one it has opened before, is dropped, and counts as a chunk that does not
open. That is the whole defence
against a replayed chunk or a replayed request.

A body is read chunk by chunk. Reading stops where fewer than 27 bytes
remain, where a length runs past the end of the body, or at a chunk that does
not open. What remains is tail.

### Records

The plaintext of a chunk is a sequence of records.

| Type | Fields | Meaning |
|---|---|---|
| `0x00` filler | the rest of the chunk | nothing; any bytes |
| `0x01` ack | `received (u64)` | the peer's stream bytes received in order so far |
| `0x02` data | `offset (u64)`, `length (u16)`, bytes | stream bytes at `offset` |
| `0x03` answer | `want (u32)`, `hold (u8)` | client only: the answer's body is `want` bytes, and the gateway may wait up to `hold` seconds before sending it |
| `0x04` lost | `request (u64)` | client only: the answer to that request never arrived |
| `0x05` close | `reason (u8)` | the session ends |

A record of an unknown type ends the chunk: the rest is ignored. So a later
version can add records. A known record cut short by the end of its chunk is
a protocol error: the chunk opened, so the peer made it, and the receiver
ends the session.

A sender puts everything it has to say in one chunk and fills the rest of
the room with a filler record; a body larger than the largest chunk
(16 MiB) ends in tail. A receiver reads as many chunks as a body holds.

Every request carries one `answer` record. The request is named by the `n`
of the chunk that carries it. The answer to a request is exactly `want` bytes
long, whatever the gateway has to say: stream bytes first, then filler, then
tail. A request that opens and carries no `answer` record, or two, is a
protocol error, and so is a `want` no answer can have: smaller than a chunk
with an `ack` (36 bytes; 102 for the opening, which msg2 precedes) or larger
than `body`.

Every body carries an `ack`.

## The stream

Each direction carries one byte stream, numbered from 0. It is the MQTT
connection.

**Receiving.** Bytes are delivered in order. Bytes that arrive ahead of the
ones before them are held, up to `window` bytes past what has been delivered;
anything further is dropped and will come again. Bytes already delivered are
dropped.

**Sending.** A sender keeps every byte until an `ack` covers it, and sends no
byte further than `window` past the last `ack` it received: the gateway stops
reading the broker's stream until the client catches up. It never infers a
loss from time. A loss is something the client knows:

- **A request that failed** (the platform reported an error, the answer was
  not `200`, none of the answer's chunks opened, or no answer came by its
  deadline, which is `hold` plus 30 seconds). The client puts the stream bytes
  that request carried, and that no `ack` covers, back at the front of its
  queue, and says `lost` with the request's name in its next request.
- **On `lost`,** the gateway puts the stream bytes it had sent in the answer
  to that request, and that no `ack` covers, back at the front of its queue.
- **A `lost` can get there before the request it names, or before that
  request's answer has left.** An answer to a request the client has given up
  on is an answer nobody would report lost, so it must carry no stream bytes.
  From a `lost` on, the gateway never opens the chunk of the request it
  names: if that request turns up late it is a body in which nothing opens.
  If the request is already there and its answer is still owed, the answer
  carries its `ack` and filler, and nothing from the stream.

A `lost` rides a request, and that request can fail too. The client repeats
a `lost` in every request it makes until one that carried it is answered. A
`lost` names a request older than the one that carries it; any other is a
protocol error.

Bytes that reach the other side twice are dropped by their offset, so a
request that arrived although the client counted it as failed does no harm.

A session holds at most 16 requests in flight. For the client a request is
in flight from the moment it is made until its answer arrives or it is
counted as failed; the client makes none past that. The gateway counts the
answers it owes, and answers a further request as it answers an unknown
path, without opening it.

Neither side remembers without bound. A receiver holds at most 64 pieces out
of order; an honest sender leaves one a body, so more is a protocol error.
A body carries at most 64 `data` records: a sender writes no more, what is
left waits for the next body, and a body with more is a protocol error.
The gateway remembers which stream bytes left in which of its last 64
unacknowledged answers; when one more leaves, it sends the oldest's bytes
again, as it would on a `lost`.

## Holding an answer

With `hold` at 0 the gateway answers at once, with what it has.

With `hold` above 0 the gateway may keep the request until it has stream
bytes to send, and no longer than `hold` seconds. `hold` is at most the bound
the transport description gives (60 seconds to begin with, under the CDN's
own limit on a silent request).

The carrier only makes this possible. The apps' sending rule holds no
request: an answer that leaves when a message arrives ties one moment on the
wire to something another person did. Every request asks for its answer at
once, and what arrives for the client waits for the next request the rule
was going to make anyway.

## Ending a session

- **Idle.** The gateway forgets a session `idle` seconds after its last
  request ended, and closes the broker stream. A held request counts as
  activity until it is answered.
- **Close.** Either side may say `close`. The gateway then forgets the
  session and closes the broker stream; the client stops using it. A `close`
  takes two bytes: a client's body with no room for them leaves at its size
  without it, and the next one with room says it. The gateway's reason is 1,
  the broker closed the stream; the client's is 0.
- **The broker closes the stream.** The gateway forgets the session then,
  not at the next request. It says `close` in the answer it is holding, or
  in the opening's answer when that is still owed, and that answer is the
  last. With no answer in hand nothing is said: the client's next request is
  one for a session that is not there, which tells it the same.
- **A session the broker has not accepted.** The broker is the one that
  knows an account. Until its answer to the session's CONNECT says it
  accepted, the session is given no file, and 10 seconds after its opening
  it is forgotten. A file packet from such a session is a protocol error.
  The CONNECT travels in the opening and the gateway hands it to the broker
  before it answers the opening, so the wait is not the client's network or
  its pace: it is the broker's check of the CONNECT with the auth service,
  which the broker gives 5 seconds. The gateway waits twice that, so the
  broker is always the first to answer.
- **A broker that stops reading.** Bodies cannot be made to wait as a socket
  can. When 1 MiB of the client's stream waits for the broker to read it, the
  gateway forgets the session.
- **Requests held when a session ends** are answered as any request for it
  is from then on.
- **After that,** a request with the session's id is answered as an unknown
  path. The client opens a new session.

After an end that follows something the client did or stopped doing (its
`close`, its silence, a protocol error), the gateway closes the broker stream
a drawn time later, not at once ([Presence](#presence)).

There is no way to resume a session. A new one costs one handshake: about
14.7 kB up and one decapsulation, sent in a burst that has that much room.
The MQTT session is persistent, so nothing queued is lost. In exchange the
keys die with the session and there is no ticket to steal.

## Who notices a dead phone

On hqn/1 the broker does, by the MQTT keep-alive. Here the gateway does: when
a session lapses it closes the broker stream, the broker sees the client go
offline, and the push that wakes the phone follows. The MQTT keep-alive
declared inside a hide session is no shorter than `idle`, so the broker never
closes a stream the carrier still holds. A PINGREQ is stream bytes like any
others: it rides a burst that happens anyway and never causes one.

## Refusals and bounds

Everything the gateway cannot authenticate gets the answer the API gives an
unknown path, with nothing added: an opening that does not open, an unknown
session id, a session request none of whose chunks open, a seventeenth
request in flight. The last two leave the session untouched. The answer
compared is the API's to a `POST`: the web server sends the gateway the
path's `POST` requests and every other method to the API, whose answer to a
browser is a page.

A copy of an opening that does not open still uses up its ephemeral, as on
hqn/1: the opening it was copied from is refused as a replay.

Admission is hqn/1's, counted on the client address nginx reports: handshakes
in progress per address, per network and in total, handshakes started per
minute, the decapsulation queue, and the memory of client ephemerals against a
replayed msg1. A network is an IPv4 /24 or an IPv6 /56: addresses are
plentiful inside one, so sessions are counted for it as well as for an
address. In addition:

| Bound | To begin with |
|---|---|
| Sessions per address | 8 |
| Sessions per network | 64 |
| Sessions in a gateway process | 20,000 |
| Request body | `body` (the profile's largest burst; nginx refuses more) |
| `want` | 36 bytes to `body` (102 to `body` for the opening) |
| Requests in flight per session | 16 |
| Stream bytes held out of order | `window`, 256 KiB |
| Stream pieces held out of order | 64 |
| `data` records in one body | 64 |
| Answers whose stream bytes are remembered | 64 |
| Chunk numbers remembered against replay | 4096 |
| A session the broker has not accepted | 10 s |
| A session with no request after its opening | 30 s |
| `idle` | 300 s |
| The client's stream not yet read by the broker | 1 MiB |
| The opening's answer waiting for the broker's first bytes | 1 s |
| Acknowledgements of presence waiting for an answer with room | 64 |

## What the carrier guarantees, and what it leaves to others

- **No size depends on the data.** A body's size is chosen first; stream
  bytes, then filler, then tail fill it.
- **Nothing real is guessed.** Stream bytes are in sealed `data` records with
  their offset. Filler is a sealed record or the tail. Tail carries nothing,
  so that it is not authenticated costs nothing.
- **A nonce is never used twice,** including across a resend.
- **The session id** lets the CDN tie a session's requests together, which
  the client address already does. It is random for each session and names
  nothing else.

Left to others: the sizes and times of bodies (the profile and the sending
rule), whether ECH is in use on this platform, the switch between modes, and
the rule that hide never falls back to hqn/1.

## The engine in hide mode

`Config.mode` is `Speed` or `Hide`. In hide mode the engine never asks its
shell for a connection. It asks for bodies to be posted (`Effect::Carry`:
the path, the bytes, how long to wait) and reads each answer; a shell posts
them with the platform's own HTTP stack, as `application/octet-stream`, with
no authorization and no cookie.

**The mode is the person's, and changes while the engine runs.**
`set_mode` closes the link of the mode it leaves (hide says `close` in one
last request, speed closes its connection) and opens the other mode's at
once, with no backoff step: nothing waits for a timer, and no moment has
both. Choosing the mode in use does nothing. The engine does not keep the
choice; the shell does, and gives it back in `Config` at the next start.
Through the binding the mode is `Config.hide` and `set_mode(hide, now)`.

**Hide never falls back.** The code that dials hqn/1, its WebSocket and the
broker's is not reached in hide mode, and the gateway's host and addresses
are never handed to the shell. When the server describes no carrier, when
the served key is not one the build pins, or when an opening fails, the
engine is offline and tries the same way in again a backoff step later.

The description is held to the build's own bounds whatever the server says:
`window` and `body` at most 1 MiB, `hold` at most 60 s, `idle` at most an
hour. One with a `body` under 16 KiB (no opening fits), no window, or a
`path` that is not a plain path on the home server is refused.

What the link does around the rule:

- At most twelve requests are under way, and never more stream bytes than
  the window past the last acknowledgement.
- A request with no answer 15 s after it left is reported lost in the next
  request; until an answer comes, one request at a time. Three in a row end
  the link. An answer that nothing opens counts the same.
- An unknown-path answer, or the gateway's `close`, ends the link at once.
  A new session is opened a backoff step later.
- On a change of network the engine says `close` in one last request, the
  size of a fetch, and opens a new session.

## The sending rule

Hide mode imitates a person using a media-feed app: pages that open, a feed
that is scrolled, an app left alone that fetches now and then, a post going
up. An observer who sees every packet sees bursts of requests with the
sizes, counts and pauses of such an app. The rule that makes them
(`core/hqchat-engine/src/hide_sender.rs`) knows nothing of what a request
carries: it decides when a request leaves, how large its body is and how
large its answer is, and the link fills that size with what is waiting, then
with filler.

### The profile

A profile (`hide_profile.rs`) is a set of distributions, each given as nine
values at evenly spaced quantiles, from the lowest seen to the highest. A
draw picks a stretch between two neighbouring values and a place inside it.

| | what it is |
|---|---|
| `open`, `scroll`, `fetch`, `post` | the four kinds of burst; each has `requests` (how many), `up` and `down` (the burst's bytes each way) and `lasts` (ms from its first request to its last) |
| `pause` | ms between two bursts while the person is there |
| `rest` | ms between two bursts once the person has left |
| `more` | ms before a burst that follows another as "load more" |
| `dwell` | ms the person stays after each thing they do |
| `pace`, `weight` | what makes one session differ from another, per cent: a pace for its pauses, a weight for what its feed brings |
| `deadline` | ms within which what the person writes has begun to leave (3000) |

The apps are built with one profile, `core/hqchat-engine/profiles/feed-site.json`.
It is fitted from recordings of a real feed site by
`services/server/test/shape/profile.ts`, which reads a recording's burst
table (`test/shape/reference/`), sorts bursts into the four kinds and takes
the quantiles. A kind recorded fewer than four times is spread by 30 % each
way around what was seen, and the file says so in its `notes`; `rest`,
`more`, `dwell`, `pace`, `weight` and `deadline` are set, not fitted. A test
keeps the file, the tool and the constants in the core equal.

A server may serve another profile in `hide.profile` of the transport
description (`HIDE_PROFILE_FILE`), so the behaviour can be retuned, or moved
to another reference app, without a release. Every value of a served profile
is held to bounds the build carries (a burst of at most 12 requests, 4 MiB
up, 16 MiB down, 10 s; pauses between half a second and two minutes; a
deadline between half a second and ten), and a profile that is not whole is
ignored for the built-in one. What a server serves changes what a session
looks like, never how much a phone can be made to send.

### The rule

- **A next burst is always scheduled.** Its kind is `scroll` while the
  person is there and `fetch` once they have left; its moment is the end of
  the burst before plus a draw from `pause` or `rest`, at the session's
  pace. Nothing the app has to send is needed for a burst to happen, and
  nothing it has to send prevents one.
- **A burst is drawn whole when it starts**: how long it lasts, its bytes
  each way, how many requests, each request's share (unequal) and its moment
  inside the burst. Sizes are drawn before anyone looks at what is waiting.
- **The session opens with an `open` burst.** Its first request is the
  carrier's opening, at least 16 KiB.
- **The person is there** for a draw from `dwell` after each thing they do:
  opening the app, bringing it back to the front, writing a message. The
  app going to the background ends it.
- **A tap.** Something the person does (a message written, the app brought
  back to the front after they had left) makes the next burst an `open`, a
  page that opens, at a moment drawn inside the deadline when it was further
  away. A tap is the same whatever was written, and when nothing was: a
  session's requests do not depend on what the person wrote, up to what a
  page's requests carry.
- **What the app writes on its own** (an acknowledgement, a receipt,
  presence, a keep-alive, what was queued while offline, an answer to
  something that arrived) rides the requests that come and changes none of
  them. One exception: the next step of a handshake a friend started, which
  the friend waits a minute for, leaves as a tap does.
- **What is too much shows.** When a burst is over and something the person
  wrote has not all left (more than a page's requests carry: a photo, a
  message to a large group), a `post` follows after a draw from `more`.
  When all the answers of a burst came back nearly full while the person is
  there, a `scroll` follows the same way, as "load more". For someone who
  left, what waits comes with the fetches and adds none.
- **No request is held.** What arrives for the client comes in the answers
  of requests that were leaving anyway: within the next `pause` while the
  person is there, within the next few `rest`s once they have left.

Whatever the profile says, a minute costs at most 32 MiB both ways: past
that, bursts are made of 1 KiB requests until the minute is over. A moment
more than five minutes ahead is a device clock that stepped back, and counts
as reached.

`hqchat_engine::shape::simulate` runs the rule on paper, against a seeded
generator and a list of writes, and gives every request of a session. The
Node addon exposes it as `shapeSimulate`: the shape tests study thousands of
sessions without waiting for a person's pauses.

### Presence

The broker tells a client's friends at once when its presence changes. A
friend in speed mode then receives a small frame a moment after the hide
client's request left, and an observer who sees both networks can tie the
two. Three things keep the moments apart:

- The client's own presence publish is never urgent: it rides the next
  request.
- The gateway keeps a hide session's presence publish back for a time it
  draws, anything up to 10 s. A later one takes the place of one still kept
  and goes no earlier than that one would have. Everything else in the
  stream goes to the broker as it comes
  (`core/hqchat-protocol/src/hide_presence.rs` reads the stream), a packet's
  bytes as each request brings them. So the broker may be inside a packet
  when the kept publish is due: the gateway then writes it after that
  packet's last byte, never inside it.
- The app publishes presence at QoS 1, and a publish kept back would keep
  its acknowledgement back with it. So the gateway acknowledges a presence
  publish itself, in the client's stream between two of the broker's
  packets, and hands the broker the same publish at QoS 0, which the broker
  answers with nothing. Presence is subscribed to at QoS 0 by everyone who
  reads it, so what the broker delivers is unchanged. A session that leaves
  more than 64 such acknowledgements waiting has broken the protocol.
- After a session ends on the client's side, the gateway closes the broker
  stream, which is what makes the broker say the client left, a drawn time
  later, up to 10 s. Presence it still kept is not said.

A receipt reaches a sender in speed mode later than it would from a speed
client, by as much as the next request is away: delivered ticks lag. That
is the cost of the receipt not making a request of its own.

## Files

In speed mode a file is one `PUT` to the upload host and one `GET` from the
media domain: a connection of its own, to another name, as large as the
file. In hide mode nothing leaves the carrier. The gateway makes those
requests for the client, and the file's bytes cross the session's stream.

The slot is asked of the API as in speed mode. What changes is who uses it.

### On the wire

A file's bytes travel as MQTT packets the broker never sees: QoS 0 PUBLISH
packets on topics under `$hide/`, where no client may publish on a broker.
The gateway takes them out of the client's stream before the broker's, and
writes its own into the broker's stream only between two of the broker's
packets. They share the stream's order, acknowledgements and resends, and
add no record to the carrier.

| Topic | From | Payload |
|---|---|---|
| `$hide/put/{job}/head` | client | lines: the length, the URL, then `name: value` headers |
| `$hide/put/{job}/data` | client | the next bytes, 32 KiB at most |
| `$hide/put/{job}/done` | gateway | the upload host's status, in decimal; `0` when it gave none |
| `$hide/get/{job}/head` | client | lines: `from most`, then the URL |
| `$hide/get/{job}/head` | gateway | `status length total`: the piece that follows, and the whole file |
| `$hide/get/{job}/data` | gateway | the next bytes of the piece, 32 KiB at most |

`job` is the client's number for the transfer. A session has four uploads
and four downloads under way at most.

**An upload passes through.** The gateway opens one `PUT` when the head
comes, with the length the client said, and writes each `data` packet into
it as it comes out of the stream. It keeps nothing of the file. The upload
host's answer is passed on whenever it comes, before the body is whole when
the host refuses early. A client that writes more than it said is told `0`
and its `PUT` is dropped.

**A download comes in pieces.** The client asks for at most 1 MiB at a time,
from where the piece before ended, and the gateway makes a `GET` with that
`Range`. The head of each piece gives the length of the whole file, and the
client asks for the next piece when one is whole. It takes no piece longer
than it asked, none that ends past the file, and no file whose length
changes between two pieces or is more than the message that names the file
allows. A media domain that ignores the range and answers with the whole
file is believed only for a file asked from its start that fits one piece.

A file's bytes fill the room a request or an answer has left after the
stream's own bytes. A message written while a file goes up leaves in the
next request, ahead of the file's next slice.

### What the gateway will ask

- **Only the media domain.** A URL must start with the origin the gateway
  was given (`NOISE_GW_HIDE_MEDIA_BASE`) and a slash, with no `..`, no
  backslash and no character outside printable ASCII. It is checked where
  the packet is read and again where the request is made.
- **Only an upload's headers**: `cache-control`, `content-disposition`,
  `content-length`, `content-type`, `if-none-match`, `x-amz-content-sha256`,
  the ones a slot may ask for. Nothing of the client goes with the request: no
  address, no cookie, no token.
- **No redirect is followed**, and a request has a minute: a media domain
  that does not answer, an upload that stands still.
- **A bound on memory.** Pieces held stay under 4 MiB for a session, 8 MiB
  for the sessions of one address and 64 MiB for all sessions together;
  past any of them a new piece is refused with `0`. An upload whose host is
  8 MiB behind is given up.
- **A piece is not kept for a client that does not take it.** When a minute
  passes in which no byte of a session's fetched pieces left, the gateway
  lets them go and writes a head with status `0` for each: the download
  failed, as it does when the media domain gives no answer.
- **Only for an account.** A file packet is acted on once the broker has
  accepted the session, never before.
- A file is 64 MiB at most, which is the server's own limit for a slot.

A gateway that was given no media domain says so by leaving `files` out of
its description. In hide mode the engine then fails a transfer as a dead
network would, and never makes it another way. The same holds for a session
that ended: the uploads under way are taken up again on the next link, as
after any network failure, and a download is reported failed.

### How a file looks

- **Sending a file is a tap**: a page opens, and posts follow until the file
  has left, as for anything too large for a page.
- **A file fetched because its message arrived** rides the requests that
  come and adds none while nobody is there. While the person is there, a
  scroll follows each burst until the file is whole, as when answers come
  back full.
- **A file the person asks for** (a video, a file kept back) is a tap.

## The shells

A shell is given a carrier for hide bodies apart from its API client, and
answers `Carry` through `on_http`: the status and the bytes, or status 0
when no answer came. A shell with no carrier answers every one with status
0, so hide mode stays offline there and speed mode is untouched.

Both carriers (`URLSessionCarrier` in `apps/apple/CoreShell`,
`OkHttpCarrier` in `apps/kotlin/shared`) hold to the same rules:

- The request goes through the client the API's requests use, with its TLS
  trust and pins: to a watcher it is one more request from the same app to
  the same host, and a certificate the app would refuse for the API is
  refused here too.
- `POST`, `Content-Type: application/octet-stream`, the body as given.
  No authorization, no cookie sent or kept, no cache, no redirect followed.
- The time allowed is the engine's (`wait_ms`), for the whole exchange. The
  client's own shorter timeout does not apply: the gateway holds a request
  open on purpose.
- An answer is read up to 1 MiB, the largest body a session allows. One
  that is longer, cut off, or late is status 0.

The apps pass the carrier to the shell.

### The switch

The mode is one choice per profile, kept on the device and never sent to
the server: a field of the profile's record on Android, a key per profile
in the app's defaults on Apple. The engine starts in it, and the switch
calls `set_mode`. It sits in Settings, in a group of its own, and says what
the mode in force costs: speed, that a network can tell which app this is and
when messages pass; hide, the data it uses and the delay it adds.

The choice is first made before the profile exists. Making a profile
starts with one question, ahead of the username: "Can your network be
trusted?" Yes is speed mode and no is hide mode; each answer says what it
costs, and the form that follows shows the answer with a way back to the
question. The profile's engine starts in the mode answered, so its first
connection never runs in the other one. Nothing is preselected: a profile
is not made until the question is answered.

The mode is shown on every tab by the status chip, which names it in every
state in hide mode (`HIDDEN`, `HIDE..`, `HIDE DOWN`) and reads as before in
speed mode.

Hide mode left without a link for 20 seconds says so under the header: "No
private connection on this network", with a control that opens Settings.
The app does not change the mode by itself and does not offer to in one
tap: the engine keeps trying through bodies, and going to speed is the
person's move, made where the switch says what speed shows.

A build offers the switch only where its deployment constants say so
(`Deployment.OFFERS_HIDE` in Kotlin, `Deployment.offersHide` in Swift), and
they say no while hide mode's traffic has not passed its shape tests. Such
a build shows no switch and runs every profile in speed mode, whatever
another build stored for it.

## In a deployment

An environment that names a path for the carrier (`hidePath` in
`infra/environments`) gets all of it; one that names none gets nothing, and
its answers are the ones it gave before.

- **The gateway** listens for it on the broker host's WireGuard address,
  port 8085 (`NOISE_GW_HIDE_PORT`, `NOISE_GW_HIDE_HOST`,
  `NOISE_GW_HIDE_PATH`). A port with no plain path of its own stops the
  process. Sessions share the decapsulation pool with hqn/1 and keep an
  admission count of their own.
- **The description** comes from the gateway itself: its private `/keys`
  page gives the path and the bounds beside the public keys, and the server
  passes them on in `GET /auth/transport` when `HIDE_ENABLED=1`. The server
  drops a description that is not a plain path of its own with bounds inside
  what any build accepts. Keys set by hand describe no carrier.
- **The profile** is the one the apps are built with unless the server is
  given another (`HIDE_PROFILE_FILE`, a file in the format above, read again
  every minute). A file that is not a whole profile is not served.
- **nginx** matches the path exactly. Its `POST` requests go to the gateway
  over WireGuard, every other method to the API. A phone makes its requests
  in bursts, so the path has a rate zone of its own: 40 requests a second
  per address, a burst of 160. Bodies keep the size limit of any request to
  this host (1 MiB): the gateway refuses what is over `body` with the answer
  to an unknown path, where nginx would answer with a page of its own.
  Answers are not buffered, and a held request has 90 seconds.
- **The CDN** needs nothing set for the path: it does not cache the answer
  to a `POST`, and a held request ends well inside the time it lets an
  origin stay silent. Whether its bot rules leave a burst of requests alone
  is not known until a phone has made one through it.

- **Files** go through the carrier wherever the environment has both the
  carrier and a media domain: the gateway is given the media domain's origin
  (`NOISE_GW_HIDE_MEDIA_BASE`, an `https://host` and nothing after it, or
  the process stops) and says `files` in its description. The broker host
  may already open connections on port 443; the media domain and the upload
  host see the gateway's address for every hide client, so a limit they
  keep per address counts all of them as one.

`/health` on the gateway's private page counts the carrier's sessions, held
requests, broker streams of ended sessions that are not closed yet, bytes of
files' pieces in memory, and refusals by reason.

## Shared with hqn/1

The handshake and its Rust responder, the gateway's admission, the CONNECT
proof, the broker listener. New here: the prologue, chunks with explicit
numbers, the stream with its acknowledgements, and the session table.

Test vectors for chunks and for the opening are shared by the Rust and the
TypeScript sides, as hqn/1's are.

## Open to change

1. **The client states the size of every answer** (`want`). One side draws
   the whole shape, and the gateway needs no profile of its own. The other
   way is for the gateway to draw answer sizes from the same profile.
2. **A loss is reported, never inferred.** The client knows when a request
   failed and says so. No timer on either side resends on suspicion. The
   price is the rule for a `lost` that outruns its request: without it,
   stream bytes could leave in an answer nobody waits for and never be
   asked for again.
3. **Answers can be held** (`hold`), and the apps hold none. Every incoming
   message waits for the next request the client was going to make anyway:
   seconds while the person is there, up to the longest `rest` once they
   have left.
4. **No resume.** A handshake for every session.
5. **The gateway, not the broker, notices a dead phone**, after `idle`
   seconds rather than the keep-alive's 90.
6. **The profile rests on one recording**, of one feed site in a desktop
   browser. Two of its four kinds were seen once or twice and one not at
   all. Recordings of the app a phone would be expected to run are what it
   should be fitted from.
7. **Files cross the gateway.** The other way is for the client to reach
   the media domain itself, shaped like the carrier: a second connection
   with its own name, and a second thing to make look like something. What
   it costs here is the gateway's bandwidth for every file of a hide
   client, and one address for all of them at the media domain.
8. **A session costs what a feed costs**: with the built-in profile, several
   megabytes a minute while the person is there, whatever is said. The
   pace is the profile's to set.
9. **An app nobody touches asks for no more because something waits.** Its
   fetches stay fetches, so an idle app shows nothing of what arrives, and
   something large arrives slowly: a first message from a new friend takes
   minutes. The other way is a scroll after a fetch that came back full,
   which brings it in seconds and shows that it came.

## What hide mode does not hide

- **That the device talks to this service's zone.** The server name of the
  requests is in clear wherever the platform does not use ECH.
- **The other calls an app makes.** Reading the friend list, registering a
  lane, asking for a media slot and deleting a file once it is fetched are
  requests of their own to the API, outside the rule, at the moment the app
  needs them. They are small and go to the same name as the carrier; the
  file itself does not leave it.
- **Which account moved which file, to the gateway.** It sees the URL it is
  asked for. The server already knows as much from the slot it gave and the
  delete it is asked for; the bytes are sealed for both.
- **A client that comes back before its last session is forgotten.** The
  broker ends the older connection itself when the new one arrives, and says
  the client left at that moment; the gateway cannot delay what the broker
  does on its own. A friend's network may show a frame as the new session
  opens.
- **That the person did something, and when.** A tap opens a page within
  the deadline. An observer cannot tell a message from coming back to the
  app, and cannot tell what was written, but sees that a page opened.
- **A first message from a new friend.** The handshake it starts is answered
  at once, in a page that opens as if the person had tapped.
- **Something large going up.** What a page's requests do not carry is
  followed by posts until it has left.
- **How late an idle app is.** Somebody who is not touching the app gets a
  message with the fetches: with the built-in profile, up to a minute after
  it was sent. A first message from a new friend carries keys, several times
  what a fetch brings, and an app that only fetches asks for no more because
  something waits: it comes down over several fetches, and with the steps
  of the handshake after it the message is read one to four minutes after it
  was sent (measured on paper, twelve runs). Between two people who are in
  the app it takes a few pauses.
- **A device that is switched off.** A session that stops making requests
  stopped.
