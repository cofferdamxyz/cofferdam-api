-- Job requests and their offers (workspace docs/product/work-wallet.md, Matching and award steps 4 to 7; decision
-- 0064, amended 2026-12-11; the founder's rulings of 2026-12-11: the worker's phone polls its offers, the accept's
-- account and inbox are held until the award, Instant first). One row per funded job, keyed by its escrow; one row
-- per listing the plane offered it to. No account is kept beside a listing: the hirer is a keyed tag, the worker a
-- Work pseudonym, and an accept's account and inbox sit on its offer only until the award, then are deleted. A job's
-- offers are deleted once it is awarded or closed, and the job itself `JOB_RETENTION_MS` after it ended, so no row ties
-- a listing's pseudonym to an escrow (whose awarded worker on Base is an account) past the job.

CREATE TABLE job_requests (
  -- `<chainId>:<escrow address in lower case>`.
  job_id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  escrow TEXT NOT NULL,
  -- HMAC of the hirer's account root under WORK_PSEUDONYM_KEY, in a domain of its own (`hirerTag`): the hirer's own
  -- status reads match it; it names no one.
  hirer_tag TEXT NOT NULL,
  -- The terms as the hirer's phone wrote them (keccak256 is the escrow's termsHash): what a worker reads and accepts.
  -- They name no person (decision 0087 question 23).
  terms TEXT NOT NULL,
  terms_hash TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('instant')),
  -- open: offers out; chosen: the window closed on a best-ranked accept, whose account and inbox the hirer reads for
  -- the award; awarded: the award is on Base and the held account and inbox are deleted; closed: no accept in the
  -- wave, or the job ended.
  state TEXT NOT NULL CHECK (state IN ('open', 'chosen', 'awarded', 'closed')),
  created_at INTEGER NOT NULL,
  -- When the first qualified accept came in; the window ends ACCEPT_WINDOW_MS later.
  first_accept_at INTEGER,
  -- When the wave's offers expire with no accept.
  expires_at INTEGER NOT NULL,
  -- When the window chose: the chosen worker's account and inbox are deleted `CHOSEN_TTL_MS` later at the latest.
  chosen_at INTEGER,
  -- When the job was awarded or closed: the row goes `JOB_RETENTION_MS` later (the cron's sweep).
  ended_at INTEGER
) WITHOUT ROWID;

CREATE TABLE job_offers (
  job_id TEXT NOT NULL REFERENCES job_requests (job_id) ON DELETE CASCADE,
  listing_id TEXT NOT NULL,
  -- The worker's handle on the offer (random, 128 bits): the escrow, whose funder is the hirer's account, is never
  -- shown to an offered worker; the chosen one meets it in the job thread at the award.
  offer_id TEXT NOT NULL UNIQUE,
  -- The listing's Work pseudonym, read from `listings` when offered: the worker's poll finds its offers by it.
  pseudonym TEXT NOT NULL,
  -- Recall's order, 0 the best: the window awards the lowest rank among the accepts.
  rank INTEGER NOT NULL,
  -- The listing's distance band from the job (`DISTANCE_BAND_KM` steps, 0 the nearest), NULL for remote work.
  distance INTEGER,
  -- offered, accepted, declined, chosen (the window's pick), passed (accepted, not picked; never a mark against the
  -- worker, decision 0064 rule 13), expired.
  state TEXT NOT NULL CHECK (state IN ('offered', 'accepted', 'declined', 'chosen', 'passed', 'expired')),
  offered_at INTEGER NOT NULL,
  accepted_at INTEGER,
  -- Held from the accept until the award is on Base (or the accept is passed), then NULL: the worker's current
  -- account and messaging inbox, for the hirer's award and job thread (decision 0059's one-time addresses replace
  -- the account when built).
  accept_account TEXT,
  accept_inbox TEXT,
  PRIMARY KEY (job_id, listing_id)
) WITHOUT ROWID;

CREATE INDEX job_offers_pseudonym ON job_offers (pseudonym, state);
CREATE INDEX job_requests_ended ON job_requests (ended_at);
