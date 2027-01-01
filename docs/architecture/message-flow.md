# Message flow

One message end to end: becoming friends, the first contact, ordinary
messages, presence and waking an offline phone. The cryptography is specified
in [e2ee-protocol.md](e2ee-protocol.md); topics and their permissions in
[emqx-acl.md](emqx-acl.md).

## Topics

| Topic | Who subscribes | Who publishes | Carries |
|---|---|---|---|
| `u/{id}/inbox` | its owner | any signed-in client | `init` frames (first contact) |
| `u/{id}/graph` | its owner | the server, through the admin API | a nudge: "your friend graph changed" |
| `u/{id}/presence` | anyone | its owner (retained, and as the Last-Will) | `{"s":"online"}` or `{"s":"offline"}` |
| `cv/{convo_id}` | the two members | the two members, until both follow the lanes | conversation frames |
| `cv/{convo_id}/0`, `/1` | the member who does not write on it | one member each | conversation frames, one direction per lane |
| `hs/{handshake_id}` | the two members | the two members, until both follow the lanes | handshake challenges and proofs |
| `hs/{handshake_id}/0`, `/1` | the member who does not write on it | one member each | handshake challenges and proofs, one direction per lane |
| `gm/{mailbox_id}` | its owner | the members of that group | what they seal for its owner in that group |

`convo_id` and `handshake_id` are random 256-bit ids minted with the
friendship and handed only to its members. A `mailbox_id` is minted when a
member joins a group, one per member and group, and handed to that group's
members; every remaining member gets a new one when anyone leaves.

### The lanes of a friendship

On a topic two members both write and both read, the broker hands each back
what they just published: every message goes down the sender's own connection
again, the same size, a moment later. To whoever watches the network that
echo marks who sent and who received.

So under each of the two topics a friendship has two lanes. Lane `0` is
written by the member whose id sorts first, lane `1` by the other; each
subscribes to the lane they do not write on. Nothing that leaves a client
comes back to it.

A client from before the lanes reads the shared topic alone, so a member
writes on their lane only when their friend reads it:

- A client says at sign-in that it knows the lanes (`lanes: true` in
  `/auth/verify`), and the answer says what the server holds for the account.
- It subscribes to the shared topics and to its friends' lanes. Once the
  broker confirmed its subscriptions it tells the server it follows the lanes
  (`POST /lanes { follows: true }`); if the broker ever refuses it a lane, it
  takes that back (`follows: false`).
- A sign-in that does not name the lanes voids the account's word: an older
  app was installed over a newer one.
- Each `/friends` row carries `split`: both members follow the lanes. The
  server nudges both whenever that may have changed. With `split` a member
  writes on their own lane, without it on the shared topic.

Both topics stay subscribed either way, and a frame is accepted on the shared
topic or on the friend's lane. A member whose list is stale for a moment
writes where the other still listens, so nothing is lost while a pair
changes over, in either direction.

## 1. Becoming friends

```mermaid
sequenceDiagram
    participant A as Alice
    participant S as server
    participant B as Bob
    A->>S: GET /users?username=bob → id
    A->>S: POST /friends/invite { to: "bob" }
    S-->>B: nudge on u/bob/graph
    B->>S: GET /friends/invites
    B->>S: POST /friends/accept { from: alice }
    S->>S: friendship row with fresh convo_id, handshake_id
    S-->>A: nudge on u/alice/graph
    A->>S: GET /friends → { id, convo_id, handshake_id, was }
    A->>S: GET /peer/{bob}/key
    A->>A: check the record hashes to id (V1), pin it
```

Both clients re-read `/friends` on every nudge, and never on a clock: a read
every minute was a beat a viewer of the network could count. Besides the
nudge, a client reads at sign-in and on every resume; once its subscriptions
are confirmed on a connection the broker kept no session for (nothing was
queued for it while away); and once more at a random moment 15 to 30 minutes
into a live connection, the net under a nudge that was lost. The server
nudges for every change those lists show, a changed username included. Both
clients subscribe to each friendship's `cv/` and `hs/` topics (the shared one and the friend's lane) and to each friend's presence, and
fetch any identity record they lack (once per contact, verified against its
id, and never replaced once pinned). `was` names the v2 id a friend's account
had before it moved to protocol v3 (see auth-flow.md); the contact under that
id is kept read-only.
Limits: 150 friends (held under concurrent accepts), 20 invites a day.
Cancelling, declining, removing and blocking all nudge both sides; removing or
blocking also retires the topic ids and drops both members' live
subscriptions to them, and a block makes the blocker's client forget the
session.

## 2. The first message

```mermaid
sequenceDiagram
    participant A as Alice
    participant S as server
    participant E as EMQX
    participant B as Bob
    A->>S: POST /prekeys/claim { peer: bob }
    S-->>A: medium-term prekey of the current week with its index and path, one-time prekey
    A->>A: check the path to the pinned prekeyRoot (V2) and the week on its own clock (V3)
    A->>A: startAsInitiator, seal "hi"
    A->>E: publish init on u/bob/inbox
    E-->>B: init
    B->>E: challenge on hs/{handshake_id}
    E-->>A: challenge
    A->>E: proof on hs/{handshake_id}
    E-->>B: proof
    B->>B: startAsResponder, open "hi"
    B->>E: reply on cv/{convo_id} (steps the ratchet)
    E-->>A: reply; Alice stops attaching the init fields
```

Bob proves each `init` transcript once while his engine runs: later frames
of the same `init` are opened directly, a new `init` is challenged again.
Until Alice hears back, every frame she sends is an `init` on Bob's inbox, so
any of them can open the session if earlier ones were lost.

An app greets the moment its user accepts a request, so that `init` can reach
the inviter before their list of friends names the sender: they read the list
on the server's nudge, three requests later, and in hide mode those wait for
the app's next page. A frame from someone who is not a friend is dropped, with
this one exception: a first contact on the inbox is kept, at most 8 frames and
1 MiB in all, each for two minutes, and handled once `/friends` names its
sender (challenged like any other, so a forged one opens nothing). Anyone can
publish such a frame, so nothing kept makes way for a newcomer; what found no
room comes again with the sender's resend.

## 3. Ordinary messages

The sender seals with the next message key (stepping first when the policy
says so) and publishes the frame at QoS 1 on `cv/{convo_id}`. A message shows
`sent` once published while the peer is online, `queued` when the peer was
offline (the broker holds it in their session), `delivered` when the peer's
receipt arrives, and `failed` if sealing or publishing threw; a failed message
can be retried under the same message id (only a message the user wrote). An
unanswered `init` is resent on its own, 60 s × 2ⁿ apart, at most six times,
while the peer is online. States only move forward, so a receipt that beats
the publish callback is not overwritten. There are no read receipts. Payloads
are padded to 256-byte size classes before sealing.

The receipt is a sealed `receipt` frame on the receiver's side of that topic (their lane, or the shared topic) whose `msgId` names
the message ([e2ee-protocol.md](e2ee-protocol.md#the-frame)): the server sees
one more small frame and learns nothing it could not already infer from timing.

The receiver checks the frame is addressed to it, from that friendship's
member, on the right topic. While the profile is locked, the core seals such a
frame to the device key as it arrived (`pending/…`, at most 1,000, of which 64
first contacts) and acknowledges it only once written; it is opened once the
user unlocks, because the ratchet state it needs is sealed behind the
profile's protection tier (Face ID, or the passcode on the reduced tier).
Nothing about a queued frame needs that unlock: the local notification says
only that a message arrived, and names the sender only for a friend already
proven. Pending frames are opened in arrival order at the unlock. The delivery
receipt is sent when a frame is opened, so a sender sees "delivered" once the
recipient has unlocked, not merely once the phone was reachable. The plaintext
is shown and stored sealed (see
[e2ee-protocol.md](e2ee-protocol.md#at-rest-on-the-device)).

## 4. While a phone is offline

Clients connect with `cleanSession = false` and subscribe at QoS 1, so EMQX
keeps an offline client's session and queues its messages until it reconnects
for seven days (`mqtt.session_expiry_interval`), at most 1,000 frames
(`mqtt.max_mqueue_len`). Past either bound frames are lost to that client; in
a group it then sees how many of a member's messages never came, from the gap
in that member's numbering.

## 5. Presence and push

On connect a client publishes `{"s":"online"}`, retained, to its presence
topic; its Last-Will is `{"s":"offline"}`. Going to the background, the app
publishes `offline` itself (`Engine::set_presence`) and holds a background task
until the frame is written, since a suspended socket would keep it "online"
until the broker gives up on the keepalive (60 s, so about 90 s).

The push bridge, inside `hqcat-server`, subscribes to every presence topic and
(through a shared subscription) to every `cv/` topic, its lanes and every
inbox. For each conversation frame it looks up the friendship's two members
and wakes each member it believes offline (on a lane, only the member who
reads that lane); a frame on an offline user's inbox (a first
contact, before the conversation topic is in use) wakes its owner. Anyone can
publish into an inbox, so the bridge bounds what a flood costs: one wake per
recipient per interval (60 s) whatever arrives meanwhile, a remembered "no
such conversation" for unknown ids, and one APNs connection reused for every
wake. The alert is content-free: title "New message", body "You have a new
message". A phone that receives it opens the app, which reconnects and drains
its queued session; reading it still needs the unlock.

In the foreground the app raises its own local notifications for messages and
invites in other conversations, titled with the sender's name and never the
text.

In hide mode ([hide-transport.md](hide-transport.md)) the topics, the frames
and the bridge are the same, and three moments move. The gateway keeps a
client's presence back for up to 10 s, and closes its broker connection as
long after its session ended. A receipt leaves with the client's next
request instead of at once, so "delivered" shows later to the sender. And
someone who is not using the app gets a message with its next fetch, up to
about a minute after it was sent, where a speed client gets it at once.

## 6. Groups

A group is a roster on the server (ids only, for routing) and a roster each
member holds, sealed for it by the group's admin; the rules are in
[e2ee-protocol.md](e2ee-protocol.md#groups).

1. **Create.** `POST /groups/create` makes a group with its creator as admin
   and only member. The name never reaches the server.
2. **Invite.** The admin invites a friend (`POST /groups/invite`); the server
   nudges the invitee's graph topic, and `GET /groups` lists the invitation.
3. **Accept.** `POST /groups/accept` gives the new member a mailbox and nudges
   the members, who read `/groups` again. The admin then seals a roster naming
   the new member for everyone. Until that roster arrives nobody seals
   anything for them, whatever the server lists.
4. **Write.** The sender keeps the message once and seals one copy per member,
   published to each member's mailbox for that group. With a member who is not
   a friend, the session opens as in section 2, the challenge and proof
   travelling on the mailbox instead of an `hs/` topic.
5. **Leave or remove.** `POST /groups/leave`, or the admin's
   `POST /groups/remove`. The server retires every mailbox id the departed
   member knew and nudges the rest. A member who leaves says so to the others
   with a sealed `leave`; the admin seals the next roster.

The push bridge resolves a `gm/` topic to its owner, so a group message wakes
an offline phone like any other, with no content.

## 7. Reports and blocking

From a message (or the conversation header), a user can report to the
operator, which uploads that message's text as they see it plus a category and
an optional note, and optionally block. The core quotes one message the
friend actually sent, or the report fails visibly. Only conversation members
may report, also for 30 days after the friendship ended, so unfriending first
does not make abuse unreportable. In a group any member may report any other,
friend or not, naming the group; whoever left it or was removed in the last
30 days still counts on both sides. A block there ends nothing on the server
but the two members' reach to each other's keys: the blocker's app seals
nothing for the blocked member and shows nothing they write. Operators work the queue with
`hqcat-ops reports` ([moderation runbook](../runbooks/moderation.md)); reports
are deleted after 90 days.
