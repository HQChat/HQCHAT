-- When someone who left a group was in it. A report from a group may name
-- only who was there at the same time as the reporter, and a row that said
-- "left within 30 days" could not tell: someone who joined after the reporter
-- had gone looked the same as someone they sat beside.
--
-- joined_at is copied from the membership when it ends. It is null on the
-- rows that were here before this: they count as having been there from the
-- start, and every one of them lapses within 30 days. left_at for those rows
-- is their window's start.

ALTER TABLE ended_group_members
  ADD COLUMN joined_at timestamptz,
  ADD COLUMN left_at   timestamptz;
UPDATE ended_group_members SET left_at = expires_at - interval '30 days';
ALTER TABLE ended_group_members
  ALTER COLUMN left_at SET NOT NULL,
  ALTER COLUMN left_at SET DEFAULT now();
