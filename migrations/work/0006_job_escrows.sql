-- The escrows the plane created (POST /v1/jobs/escrow), watched for disputes (workspace decision 0130 rule 12): the
-- shipped escrow pays the worker in full when a dispute outlives its window unruled, so the minute cron reads each open
-- escrow's state and flags one that enters Disputed for the Cofferdam Safe to rule in time. Public facts only: the
-- escrow's address is on Base already (the factory's event); no account, terms or person is kept.

CREATE TABLE job_escrows (
  -- `<chainId>:<escrow address in lower case>`.
  escrow_id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  escrow TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- When the cron last read the escrow on Base (0 never).
  checked_at INTEGER NOT NULL DEFAULT 0,
  -- The state Base answered at that read.
  state TEXT,
  -- When the cron first saw it Disputed: the Safe must rule within the escrow's dispute window from the dispute itself.
  disputed_at INTEGER,
  -- 1 once the escrow reached a final state (Released, Cancelled, Refunded, Void): never read again.
  done INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX job_escrows_open ON job_escrows (done, checked_at);
