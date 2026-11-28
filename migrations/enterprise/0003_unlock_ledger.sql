-- The unlock ledger (decision 0103 rule 6, decision 0106 rules 12 and 16; build
-- plan D1). A company holds unlocks in lots, each with its source and expiry, and
-- every change to a lot is one row of an append-only journal. A lot's `remaining`
-- always equals the sum of its journal's deltas (`test/enterpriseLedger.test.ts`).
-- The rules (what is spent first, what expires, what may be refused) are code:
-- `src/services/enterprise/unlocks.ts`.
--
-- Individuals hold no unlocks at launch (decision 0106 rule 8), so every lot
-- belongs to a company.

CREATE TABLE unlock_lots (
  lot_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  -- grant: 0103's one-time free grant, 5, never expiring.
  -- plan: a month's included unlocks (Team 5; Enterprise by contract), 60 days.
  -- pack: a bought pack, 12 months (proposed, 0103 question 6).
  -- review_credit: one unlock back for a review (0103 rule 6), 12 months (assumed).
  source text NOT NULL CHECK (source IN ('grant', 'plan', 'pack', 'review_credit')),
  quantity integer NOT NULL CHECK (quantity > 0),
  remaining integer NOT NULL CHECK (remaining >= 0 AND remaining <= quantity),
  granted_at timestamptz NOT NULL,
  -- Null: never expires (the grant only).
  expires_at timestamptz CHECK (expires_at > granted_at),
  -- A plan lot's period: the start of the month it was issued for.
  period_start timestamptz,
  -- A pack's purchase: its currency, what was paid for the whole pack, whether at a
  -- launch price, and the Stripe object it came from.
  currency currency,
  price_minor integer CHECK (price_minor >= 0),
  launch_price boolean,
  stripe_ref opaque_ref UNIQUE,
  -- Set when the lot is emptied by expiry or by a refund.
  closed_at timestamptz,
  closed_reason text CHECK (closed_reason IN ('expired', 'refunded')),
  CHECK ((source = 'grant') = (expires_at IS NULL)),
  CHECK ((source = 'plan') = (period_start IS NOT NULL)),
  CHECK ((source = 'pack') = (stripe_ref IS NOT NULL AND currency IS NOT NULL
                              AND price_minor IS NOT NULL AND launch_price IS NOT NULL)),
  CHECK ((closed_at IS NULL) = (closed_reason IS NULL)),
  CHECK (closed_reason IS NULL OR remaining = 0),
  CHECK (closed_reason IS DISTINCT FROM 'refunded' OR source = 'pack')
);
-- 0103: "granted once and does not renew".
CREATE UNIQUE INDEX unlock_lots_one_grant ON unlock_lots (company_anchor) WHERE source = 'grant';
-- One plan issue per company and month.
CREATE UNIQUE INDEX unlock_lots_one_plan_issue ON unlock_lots (company_anchor, period_start) WHERE source = 'plan';
CREATE INDEX unlock_lots_open ON unlock_lots (company_anchor, expires_at) WHERE remaining > 0;

-- The journal. Every write carries an idempotency key, namespaced by its kind
-- (`spend:<handshake>`, `stripe:<event>`), so a retried webhook or handshake is
-- one entry.
CREATE TABLE unlock_entries (
  entry_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_anchor company_anchor NOT NULL REFERENCES companies,
  lot_id uuid NOT NULL REFERENCES unlock_lots,
  kind text NOT NULL CHECK (kind IN ('grant', 'plan_issue', 'pack_purchase', 'review_credit',
                                     'spend', 'expire', 'refund')),
  delta integer NOT NULL CHECK (delta <> 0),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 200),
  -- A spend's job and the worker it unlocked, both opaque: a job id and the
  -- handshake's counterpart reference. Never an address.
  job_ref opaque_ref,
  counterpart_ref opaque_ref,
  -- A review credit's spend: the unlock it gives back.
  spend_entry_id bigint REFERENCES unlock_entries,
  created_at timestamptz NOT NULL,
  CHECK ((kind IN ('grant', 'plan_issue', 'pack_purchase', 'review_credit')) = (delta > 0)),
  CHECK ((kind = 'spend') = (job_ref IS NOT NULL AND counterpart_ref IS NOT NULL)),
  CHECK (kind <> 'spend' OR delta = -1),
  CHECK ((kind = 'review_credit') = (spend_entry_id IS NOT NULL))
);
-- One review credit per spend.
CREATE UNIQUE INDEX unlock_entries_one_review_credit
  ON unlock_entries (spend_entry_id) WHERE kind = 'review_credit';
CREATE INDEX unlock_entries_by_company ON unlock_entries (company_anchor, created_at);
CREATE INDEX unlock_entries_spends_by_job ON unlock_entries (company_anchor, job_ref) WHERE kind = 'spend';

CREATE TRIGGER unlock_entries_append_only
  BEFORE UPDATE OR DELETE ON unlock_entries
  FOR EACH ROW EXECUTE FUNCTION enterprise_append_only();

-- Escrow-fee credit (0103 rule 6): an unlock followed by a funded escrow with the
-- same worker becomes credit against the protocol fee of that escrow, never a
-- refund and never paid out (decision 0106 rule 13). The fee router, not built,
-- applies it.
CREATE TABLE escrow_fee_credits (
  credit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  spend_entry_id bigint NOT NULL UNIQUE REFERENCES unlock_entries,
  counterpart_ref opaque_ref NOT NULL,
  -- The escrow's job, opaque; never the escrow's address.
  job_ref opaque_ref NOT NULL,
  currency currency NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'void')),
  created_at timestamptz NOT NULL,
  applied_at timestamptz,
  CHECK ((status = 'applied') = (applied_at IS NOT NULL))
);
