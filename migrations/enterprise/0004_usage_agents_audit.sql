-- AI usage rollups, agent connections and the audit log (decision 0106 rules 6,
-- 7 and 12; build plan B4, B5, E2).

-- ── AI usage, one row a day per company, person, source, connection and tool ──
-- The meter is exact in a Durable Object per company (B5); this is its daily
-- rollup, for the Usage page and Enterprise overage. Counts only, never content
-- (rule 12: the company, the person's pseudonym and the source).
CREATE TABLE ai_usage_daily (
  company_anchor company_anchor NOT NULL REFERENCES companies,
  day date NOT NULL,
  -- The company pseudonym of the person, null for a company-wide connection.
  member_pseudonym opaque_ref,
  source text NOT NULL CHECK (source IN ('console', 'connector', 'connection')),
  connection_id uuid,
  -- The tool or op that ran the model, null for a console chat turn.
  tool text CHECK (tool ~ '^[a-z0-9_.:-]{1,64}$'),
  credits bigint NOT NULL CHECK (credits >= 0),
  calls integer NOT NULL CHECK (calls >= 0),
  UNIQUE NULLS NOT DISTINCT (company_anchor, day, member_pseudonym, source, connection_id, tool)
);

-- ── Agent connections (rule 7) ───────────────────────────────────────────────
-- A company's AI or a member's own, by Enterprise-Managed Authorization or the
-- connector's OAuth. `read`, or `read` and `draft`; a budget, 90 days, revocable.
-- Never a signer, never a role grant.
CREATE TABLE agent_connections (
  connection_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_anchor company_anchor NOT NULL REFERENCES companies,
  scope_kind text NOT NULL CHECK (scope_kind IN ('company', 'personal')),
  -- A personal connection's member; it sees no more than the member's role.
  member_id uuid REFERENCES members,
  -- The member who made it (`it_admin` for a company-wide one).
  created_by uuid NOT NULL REFERENCES members,
  via text NOT NULL CHECK (via IN ('ema', 'oauth')),
  -- The MCP client's id (a Client ID Metadata Document URL or a registered id) and
  -- the name it shows.
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 500),
  client_name text CHECK (length(client_name) <= 200),
  scopes text[] NOT NULL CHECK (scopes <@ ARRAY['read', 'draft'] AND 'read' = ANY (scopes)),
  -- AI credits a month this connection may spend, null for the company's budget.
  budget_credits_month integer CHECK (budget_credits_month >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  renewed_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text CHECK (revoked_reason IN ('member', 'admin', 'scim', 'company_switch')),
  CHECK ((scope_kind = 'personal') = (member_id IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX agent_connections_live ON agent_connections (company_anchor) WHERE revoked_at IS NULL;

-- ── The audit log (rule 6, build plan D1 and E2) ─────────────────────────────
-- Who, which connection, what, when and the result's size; never a prompt, an
-- answer, an email or an address. Append-only.
CREATE TABLE audit_log (
  audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_anchor company_anchor NOT NULL REFERENCES companies,
  at timestamptz NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind IN ('member', 'connection', 'founder', 'stripe', 'system')),
  -- A member's pseudonym, a connection id, or null for the founder, Stripe or the plane.
  actor_ref opaque_ref,
  connection_id uuid,
  action text NOT NULL CHECK (action ~ '^[a-z0-9_.:-]{1,64}$'),
  tool text CHECK (tool ~ '^[a-z0-9_.:-]{1,64}$'),
  result_bytes integer CHECK (result_bytes >= 0),
  -- Structured detail with fixed keys chosen by the writer, at most 2 KB, and never
  -- an address (the same pattern as `opaque_ref`).
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (octet_length(detail::text) <= 2048 AND detail::text !~* '0x[0-9a-f]{40}([^0-9a-f]|$)')
);
CREATE INDEX audit_log_by_company ON audit_log (company_anchor, at DESC);

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION enterprise_append_only();
