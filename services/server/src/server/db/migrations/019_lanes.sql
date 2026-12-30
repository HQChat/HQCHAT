-- The lanes of a friendship. Two friends share a conversation topic and a
-- handshake topic, which both write and both read, so the broker hands each
-- back what they just published. Under each topic a friendship now has two
-- lanes (cv/{id}/0 and /1, hs/{id}/0 and /1): each member writes on their own
-- and reads the other's.
--
-- A member may write on their lane only when their friend reads it, and a
-- client from before the lanes reads the shared topic alone. So each account
-- carries whether its client follows the lanes: said by the client once the
-- broker confirmed its subscriptions, void when a client that does not know
-- the lanes signs in. A /friends row says "split" when both members follow
-- them. Nothing about who talks to whom: one flag per account.

ALTER TABLE users ADD COLUMN follows_lanes boolean NOT NULL DEFAULT false;
