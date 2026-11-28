-- The enterprise Postgres (workspace decisions 0072 and 0106; build plan
-- docs/runbooks/cofferdam-ai-build.md, step B4). PlanetScale Postgres in a
-- database of its own, never the XMTP one, reached by the plane through
-- Hyperdrive once the founder creates both (build plan A3). Applied by
-- `scripts/enterprise/migrate.mjs` with the migration role, never by the Worker.
--
-- Wallet isolation (rules/cofferdam-enterprise.md, decision 0106 rule 11): no
-- column here or in any later migration holds an account address, a Safe
-- address, a nullifier, a passport binding, a KYC status or a handle-to-address
-- mapping. Companies are keyed by `companyAnchor`; people by an opaque member id,
-- their Better Auth user id and their company pseudonym (enterprise §6.3).
-- `test/enterpriseSchema.test.ts` holds this for every migration.
--
-- Better Auth's own tables (users, sessions, accounts, organisations, SSO and
-- SCIM) come from its generator at step C1 and are not written here.

-- An opaque reference: a Better Auth user id, a company pseudonym, a job id, a
-- Stripe object id. Never an account address (0x and 40 hex digits, alone or
-- inside a longer string), and short enough to never carry a document.
CREATE DOMAIN opaque_ref AS text
  CHECK (length(VALUE) BETWEEN 1 AND 200 AND VALUE !~* '0x[0-9a-f]{40}([^0-9a-f]|$)');

-- keccak256("cofferdam-company-v1" || canonicalDomain), 0x and 64 lower-case hex
-- (`src/services/company.ts`). A pure function of the domain, never an address.
CREATE DOMAIN company_anchor AS text
  CHECK (VALUE ~ '^0x[0-9a-f]{64}$');

CREATE DOMAIN market AS text CHECK (VALUE IN ('us', 'br', 'mx'));
CREATE DOMAIN currency AS text CHECK (VALUE IN ('USD', 'BRL', 'MXN'));

-- The dashboard roles of enterprise §6.1. Witness kinds are org-tree roles and
-- never appear here.
CREATE DOMAIN member_role AS text
  CHECK (VALUE IN ('it_admin', 'finance', 'tax_officer', 'recruiter', 'hr', 'viewer'));

-- Append-only tables (the unlock journal, the audit log) refuse UPDATE and DELETE.
CREATE FUNCTION enterprise_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;

-- ── Companies ────────────────────────────────────────────────────────────────
-- A company exists once its domain is proven by the DNS TXT record
-- (`_cofferdam-verify.<domain>`, decision 0106 rule 9 step 2); the proof gives
-- the anchor and 0103's free grant.
CREATE TABLE companies (
  company_anchor company_anchor PRIMARY KEY,
  -- The verified canonical domain the anchor derives from (`canonicalizeDomain`).
  canonical_domain text NOT NULL UNIQUE CHECK (canonical_domain = lower(canonical_domain)),
  display_name text CHECK (length(display_name) <= 200),
  -- The market the company buys in: its prices and currency (decision 0106 rule 16).
  market market NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  -- The Stripe customer, whose metadata carries the anchor and nothing else of ours
  -- (decision 0106 rule 13). Null until the first checkout.
  stripe_customer_id opaque_ref UNIQUE,
  -- `it_admin` may turn members' personal agent connections off (decision 0106 rule 7).
  personal_connections_enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ── Domains ──────────────────────────────────────────────────────────────────
-- A pending proof, before the company exists. One check a minute (enterprise §4.2).
CREATE TABLE domain_challenges (
  challenge_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_domain text NOT NULL CHECK (canonical_domain = lower(canonical_domain)),
  -- The Better Auth user who asked for it.
  requested_by opaque_ref NOT NULL,
  -- The value after `cofferdam-site-verification=`: 32 hex (rules/cofferdam-enterprise.md).
  txt_token text NOT NULL CHECK (txt_token ~ '^[0-9a-f]{32}$'),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_checked_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX domain_challenges_by_domain ON domain_challenges (canonical_domain);

-- Every domain a company has proven: the primary one the anchor derives from, and
-- later aliases (enterprise §12.4).
CREATE TABLE company_domains (
  canonical_domain text PRIMARY KEY CHECK (canonical_domain = lower(canonical_domain)),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  is_primary boolean NOT NULL DEFAULT false,
  verified_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX company_domains_one_primary ON company_domains (company_anchor) WHERE is_primary;

-- ── Members ──────────────────────────────────────────────────────────────────
CREATE TABLE members (
  member_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  -- Better Auth's user id; null while SCIM has staged the person and they have
  -- not signed in (enterprise §6.3).
  user_ref opaque_ref,
  -- The company pseudonym: derived by the plane from the company's salt and the
  -- member's IdP subject, never from a nullifier (enterprise §6.3).
  pseudonym opaque_ref NOT NULL,
  status text NOT NULL CHECK (status IN ('staged', 'invited', 'active', 'deactivated')),
  -- The Managed account's state as the console shows it (decision 0106 rule 10):
  -- never an address. `created` is counterfactual; `active` is deployed at the
  -- person's first SSO sign-in (rule 9 step 5).
  managed_account text NOT NULL DEFAULT 'none' CHECK (managed_account IN ('none', 'created', 'active')),
  joined_at timestamptz,
  deactivated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_anchor, pseudonym),
  UNIQUE (company_anchor, user_ref)
);

CREATE TABLE member_roles (
  member_id uuid NOT NULL REFERENCES members ON DELETE CASCADE,
  role member_role NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (member_id, role)
);

-- ── Invitations ──────────────────────────────────────────────────────────────
-- Sent by the plane from `invites@mail.cofferdam.ai` (decision 0106 rule 9); the
-- email holds only a sign-in link. Created, Sent, Bounced or Active in the console.
CREATE TABLE invitations (
  invitation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  -- Where the invite goes. Read only to send it and to match the sign-in.
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 320 AND position('@' IN email) > 1),
  role member_role NOT NULL,
  -- SHA-256 of the invite token, hex; the token itself is never stored.
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'sent', 'bounced', 'accepted', 'revoked', 'expired')),
  invited_by uuid REFERENCES members,
  -- The member row the invite stands for: set when the invite creates the row
  -- (status `invited`, with the counterfactual Managed account of decision 0106
  -- rule 9) or at acceptance at the latest. Seats count an open invitation only
  -- while it names no member, so one person is one seat.
  member_id uuid REFERENCES members,
  -- 14 days (enterprise §4.2).
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'accepted' OR member_id IS NOT NULL)
);
CREATE UNIQUE INDEX invitations_one_open_per_email
  ON invitations (company_anchor, lower(email)) WHERE status IN ('created', 'sent');
