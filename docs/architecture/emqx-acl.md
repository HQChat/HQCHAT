# The broker's topic policy

`infra/emqx/acl.conf` is the authorization policy for clients, but for one
question: who may publish into somebody else's inbox, which the broker asks
the auth service ([below](#publishing-into-an-inbox)). The file is static: no
database lookup, no cache, and no per-user rows. The push bridge, a superuser
on the internal listener, bypasses both.

## The rules

Evaluated top to bottom, first match wins. `${clientid}` is the authenticated
client id, which the CONNECT proof forces to equal the username.

| Action | Topics | Who |
|---|---|---|
| publish | `u/${clientid}/presence` | the owner (retained, at most 1 KB, and as the Last-Will) |
| subscribe | `u/+/presence` | any client |
| subscribe | `u/${clientid}/inbox`, `u/${clientid}/graph` | the owner |
| publish, never retained | `u/${clientid}/inbox`, `cv/+`, `hs/+`, `cv/+/0`, `cv/+/1`, `hs/+/0`, `hs/+/1`, `gm/+` | any client |
| subscribe | `cv/+`, `hs/+`, `cv/+/0`, `cv/+/1`, `hs/+/0`, `hs/+/1`, `gm/+` | any client |
| publish, never retained | `u/{id}/inbox` of another client | whoever the auth service says reaches its owner |
| anything else | | denied |

`no_match = deny`, and `deny_action = ignore`: a refused packet is dropped and
the connection stays up. The broker still acknowledges a refused publish, so
a client cannot tell a refusal from a delivery.

`cv/+/0|1` and `hs/+/0|1` are the two lanes of a friendship (`cv/{id}/0` and
`/1`, see [message flow](message-flow.md#the-lanes-of-a-friendship)): each
member writes on one and reads the other. The broker does not check which
member holds which lane, since that takes the friendship and the broker knows
none. Whoever holds the id could already write on the shared topic, and a
frame is sealed to its reader and authenticated by the ratchet, so a member
writing on the other's lane gains nothing over writing on the shared one.

## Publishing into an inbox

An inbox takes one kind of frame, the first of a session, and a session
starts from the other side's prekeys. So the rule for writing there is the
rule for claiming prekeys (`POST /prekeys/claim`): the sender is a friend of
the owner, or a member of a group the two share with no block either way.
The broker knows no friendship, so it asks: the file has no rule that matches
a publish to another client's `u/{id}/inbox`, and a request no rule matches
goes to the second authorization source, `POST /mqtt/authz` on the auth
service, with the client id, the topic and the action.

A rule cannot say "anything but that topic". The file therefore ends with the
refusals spelled out (every other subscription, every other retained publish,
every publish that is not three levels deep or sits under `cv/`, `hs/`, `gm/`,
a presence or a graph topic) instead of one rule that refuses the rest. What
reaches the hook is a publish to a three-level topic the file has no rule
for; the hook allows an inbox and refuses anything else without a lookup.

- Nothing is cached in the broker: a block or the end of a friendship holds
  from the next frame.
- The service caps the lookups one client can cause in a minute, in memory;
  past the cap it refuses without asking the database.
- With no answer from the service (a restart, a failed query) the broker
  refuses the publish like any unmatched request. A first frame that gets no
  reply is sent again by the client after a minute, then at growing
  intervals, so a restart delays a first contact and loses none.
- `/health` reports the hook as `emqx.authz.http`, and a broker without it as
  `emqx.authz`.

Only the inbox depends on the service. Conversations, handshakes and group
mailboxes stay on ids, which the broker checks alone, so a message in an
open session never waits on the auth service.

## Why `cv/+` open to everyone is safe

A conversation or handshake topic is named by a random 256-bit id minted with
the friendship and given only to its two members (`GET /friends`). Knowing the
id is the permission. That holds only because clients cannot subscribe with a
wildcard (`mqtt.wildcard_subscription = false` for every client listener):
otherwise `cv/#` would match these rules and read every conversation's
ciphertext and metadata. The broker watch checks this setting and reports
`emqx.wildcard_subscription` as unhealthy on `/health` if it is ever on.

When a friendship ends, its ids are deleted with the row and the server drops
both members' live subscriptions through the admin API, so a former friend
keeps nothing but an id that no new member will ever be given.

## Group mailboxes

`gm/{id}` is one member's mailbox for one group: a random 256-bit id minted
by the server when the member joins and given to that group's members
(`GET /groups`), who publish there what they seal for its owner. It works as a
conversation id does: knowing it is the permission, and the same wildcard
setting is what makes that hold. One topic per group, not one per co-member,
keeps a client under the broker's 512 subscriptions.

Whoever leaves a group knows every member's mailbox id. So when a member
leaves or is removed, or their account is deleted or banned, the server
replaces the id of every member who stays and drops the live subscriptions
to the old ones through the admin API. A frame published to an old id after
that reaches nobody: senders read `/groups` again on the graph nudge and
send to the new ids.

A member of the group can subscribe to another member's mailbox while both
are in it. What they get is ciphertext sealed for someone else, on sessions
they are not part of, and the timing of messages they mostly receive
themselves; the broker cannot tie an id to its owner without a lookup, so the
policy does not try to.

The push bridge wakes a mailbox's owner as it wakes a conversation's members,
and reaching a co-member's prekeys (`POST /prekeys/claim`) is allowed to
friends and to members of one group with no block either way.

## What the policy does not hide

- **Presence:** any signed-in client can subscribe to any `u/{id}/presence`.
- **Inboxes:** a friend, or a member of a shared group, can publish into an
  inbox whatever they like, at up to 50 messages per second per connection.
  Clients drop what is no first frame from a contact and bound what forged
  first contacts can make them hold; the push bridge wakes an inbox's owner
  at most once per interval.
- **Graph nudges** carry no information: the client's answer is an
  authenticated `GET /friends`.

## Checking a deployed broker

```bash
curl -s 127.0.0.1:8090/health | jq .broker    # on the app host; [] is healthy
```

An empty list means every node runs, authentication answers, the file source
and the inbox hook are loaded with `no_match = deny`, and client wildcards
are off.
