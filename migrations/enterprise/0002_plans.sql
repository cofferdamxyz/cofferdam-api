-- Plans and subscriptions (decision 0106 rules 12, 13 and 16; build plan D1).
-- A company with no live subscription is on Free. The plan's limits are code
-- (`src/services/enterprise/plans.ts`); this holds what a company bought and an
-- Enterprise contract's own terms. Stripe's webhook is the only writer of
-- subscriptions and purchases (build plan D2); the founder's audited admin route
-- is the only writer of contracts (D1).

CREATE TABLE subscriptions (
  subscription_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  plan text NOT NULL CHECK (plan IN ('team', 'enterprise')),
  billing_interval text NOT NULL CHECK (billing_interval IN ('month', 'year')),
  market market NOT NULL,
  currency currency NOT NULL,
  -- What the company pays each interval, in the currency's minor unit. A launch
  -- price is kept for as long as the subscription lives (revenue.md's down-only
  -- rule, decision 0106 rule 16).
  price_minor integer NOT NULL CHECK (price_minor >= 0),
  launch_price boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')),
  -- Null for an Enterprise contract invoiced by hand.
  stripe_subscription_id opaque_ref UNIQUE,
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz NOT NULL CHECK (current_period_end > current_period_start),
  created_at timestamptz NOT NULL DEFAULT now(),
  canceled_at timestamptz
);
CREATE UNIQUE INDEX subscriptions_one_live
  ON subscriptions (company_anchor) WHERE status IN ('active', 'past_due');

-- An Enterprise contract's terms (build plan C4, D1): what the founder set for the
-- company, in place of the plan's defaults. Null members: unlimited.
CREATE TABLE plan_contracts (
  company_anchor company_anchor PRIMARY KEY REFERENCES companies,
  members_limit integer CHECK (members_limit > 0),
  ai_credits_month integer NOT NULL CHECK (ai_credits_month >= 0),
  unlocks_month integer NOT NULL CHECK (unlocks_month >= 0),
  -- Overage, in minor units per 2,000 AI credits (decision 0106 question 2).
  overage_minor_per_2000 integer CHECK (overage_minor_per_2000 >= 0),
  currency currency NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The lowest price a company has bought a product at, per market: what it keeps
-- under the down-only rule (decision 0106 rule 16, 0103 rule 6's launch prices).
-- `product` is a key of the price book (`team_month`, `team_year`, `pack_5`, …).
CREATE TABLE price_locks (
  company_anchor company_anchor NOT NULL REFERENCES companies,
  product text NOT NULL CHECK (product ~ '^[a-z0-9_]{1,40}$'),
  market market NOT NULL,
  currency currency NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor >= 0),
  locked_at timestamptz NOT NULL,
  PRIMARY KEY (company_anchor, product, market)
);
