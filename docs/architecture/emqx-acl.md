# The broker's topic policy

`infra/emqx/acl.conf` is the whole authorization policy for clients. It is a
static file: no database lookup, no cache, and no per-user rows. The push
bridge, a superuser on the internal listener, bypasses it.

## The rules

Evaluated top to bottom, first match wins. `${clientid}` is the authenticated
client id, which the CONNECT proof forces to equal the username.

| Action | Topics | Who |
|---|---|---|
| publish | `u/${clientid}/presence` | the owner (retained, at most 1 KB, and as the Last-Will) |
| subscribe | `u/+/presence` | any client |
| subscribe | `u/${clientid}/inbox`, `u/${clientid}/graph` | the owner |
| publish, never retained | `u/+/inbox`, `cv/+`, `hs/+`, `cv/+/+`, `hs/+/+`, `gm/+` | any client |
| subscribe | `cv/+`, `hs/+`, `cv/+/+`, `hs/+/+`, `gm/+` | any client |
| anything else | | denied |

`no_match = deny`, and `deny_action = ignore`: a refused packet is dropped and
the connection stays up.

`cv/+/+` and `hs/+/+` are the two lanes of a friendship (`cv/{id}/0` and
`/1`, see [message flow](message-flow.md#the-lanes-of-a-friendship)): each
member writes on one and reads the other. The broker does not check which
member holds which lane, since that takes the friendship and the broker knows
none. Whoever holds the id could already write on the shared topic, and a
frame is sealed to its reader and authenticated by the ratchet, so a member
writing on the other's lane gains nothing over writing on the shared one.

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
- **Inboxes:** any signed-in client can publish into any inbox, because a first
  contact has nowhere else to go. Clients drop frames from non-contacts and
  bound what forged first contacts can make them hold, and each connection is
  limited to 50 messages per second; the push bridge wakes an inbox's owner
  at most once per interval.
- **Graph nudges** carry no information: the client's answer is an
  authenticated `GET /friends`.

## Checking a deployed broker

```bash
curl -s 127.0.0.1:8090/health | jq .broker    # on the app host; [] is healthy
```

An empty list means every node runs, authentication answers, the file source
is loaded with `no_match = deny`, and client wildcards are off.
