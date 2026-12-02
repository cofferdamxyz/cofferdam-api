-- Holds: a company role's unlock (decision 0106 question 9, ruled 2026-12-02 by
-- the founder with every recommendation of
-- docs/product/cofferdam-ai-company-unlocks.md). One unlock per role: held from a
-- lot when the role is posted and its waves start (no unlock, no posting), spent
-- at the first worker's accept, released when the role ends with no accept. A
-- held unit stays in its lot's `remaining` and is counted in `held`, so the
-- journal's sum still equals `remaining`; it is spent or released as if its lot
-- had not expired, and it counts as used for the 14-day pack refund.

ALTER TABLE unlock_lots ADD COLUMN held integer NOT NULL DEFAULT 0;
ALTER TABLE unlock_lots ADD CONSTRAINT unlock_lots_held_within CHECK (held >= 0 AND held <= remaining);

CREATE TABLE unlock_holds (
  hold_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  -- The match-only role, opaque (its id in the job request's store); a re-post is
  -- a new role.
  role_ref opaque_ref NOT NULL,
  lot_id uuid NOT NULL REFERENCES unlock_lots,
  -- The company pseudonym of the member who posted the role (enterprise §6.3).
  member_pseudonym opaque_ref NOT NULL,
  status text NOT NULL CHECK (status IN ('held', 'spent', 'released')),
  held_at timestamptz NOT NULL,
  settled_at timestamptz,
  -- The journal's spend: the role's own, or the closed role's it was carried from.
  spend_entry_id bigint REFERENCES unlock_entries,
  -- A leaver's closed role re-posted within 14 days carries its spent unlock
  -- (question 6 of the reference design): the new role's hold is spent from birth.
  carried_from uuid REFERENCES unlock_holds,
  UNIQUE (company_anchor, role_ref),
  CHECK ((status = 'held') = (settled_at IS NULL)),
  CHECK ((status = 'spent') = (spend_entry_id IS NOT NULL)),
  CHECK (carried_from IS NULL OR status = 'spent')
);
CREATE UNIQUE INDEX unlock_holds_one_carry ON unlock_holds (carried_from) WHERE carried_from IS NOT NULL;
CREATE INDEX unlock_holds_live ON unlock_holds (company_anchor) WHERE status = 'held';
