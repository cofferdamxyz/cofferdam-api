-- The generated Cofferdam layer over ESCO and the worker corrections that feed it
-- (workspace decisions 0075 and 0120, docs/product/engine.md, Token registry).
-- ESCO stays the spine: nothing here edits ESCO's rows. Apply with:
--   wrangler d1 migrations apply cofferdam-work --remote

-- Decision 0075: a worker's correction at the end of the CV review, one row per
-- string and token. It holds no account, pseudonym, document, listing or profile id,
-- and a hirer's words never make one. The row's id is derived from its key.
CREATE TABLE registry_corrections (
  id TEXT PRIMARY KEY,
  -- The claim's string, normalized as the exact-label shortcut compares it.
  label_norm TEXT NOT NULL,
  -- The string as the latest correction wrote it, for Clef and the reviewer.
  label TEXT NOT NULL,
  lang TEXT NOT NULL,
  -- The coarse region of the worker's listing (br-sp, mx), the market the band reads.
  region TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pos', 'skill', 'cert')),
  -- The token the worker confirmed or chose: always one the registry holds.
  token TEXT NOT NULL REFERENCES registry_tokens (token),
  -- Distinct passport-bound workers, the only ones that count; accounts with no passport
  -- are kept apart and shown in the split only (decisions 0075 rule 2, 0120 ruling 2).
  workers INTEGER NOT NULL DEFAULT 0,
  unbound INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  UNIQUE (label_norm, lang, region, kind, token)
-- WITHOUT ROWID, here and on the marks: rows are kept in key order (a hash), so no
-- rowid records the order of writes, which would join one review's strings again.
) WITHOUT ROWID;
CREATE INDEX registry_corrections_string ON registry_corrections (label_norm, lang, kind);

-- Each correction's one-way mark: an HMAC, under WORK_CORRECTION_KEY, of the account
-- and the string. One mark per string (string_id: the string, its language and kind),
-- so a worker counts once for a string however often they correct it, and a worker who
-- changes their mind moves their count to the new token. Two strings of one worker
-- carry unrelated marks. Rotating the key restarts the dedupe.
CREATE TABLE registry_correction_marks (
  string_id TEXT NOT NULL,
  mark TEXT NOT NULL,
  correction_id TEXT NOT NULL REFERENCES registry_corrections (id),
  -- Whether the account was bound to a passport when the correction was captured.
  tier TEXT NOT NULL CHECK (tier IN ('bound', 'unbound')),
  -- Where the worker said it: the CV review, or the chat.
  source TEXT NOT NULL CHECK (source IN ('cv_review', 'chat')),
  -- The token the pipeline proposed for this claim; NULL when it found none.
  proposed TEXT REFERENCES registry_tokens (token),
  at INTEGER NOT NULL,
  PRIMARY KEY (string_id, mark)
) WITHOUT ROWID;
CREATE INDEX registry_correction_marks_correction ON registry_correction_marks (correction_id);

-- Decision 0120: every change to the layer, proposed, ruled and applied, with its
-- rationale, counts and checks. A correction's proposal comes from Clef's choice among
-- the four change types; a generated batch's load and withdrawal are logged here too.
CREATE TABLE registry_layer_changes (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL CHECK (origin IN ('correction', 'generator')),
  change TEXT NOT NULL CHECK (change IN ('add_label', 'mark_ambiguous', 'propose_emergent', 'no_change', 'load_batch', 'withdraw_batch')),
  -- proposed: in the review queue; approved: a person approved it, not yet applied;
  -- applied; rejected; closed: logged with nothing to apply (no change, or Clef under its
  -- floor); reverted: applied, then undone.
  status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'applied', 'rejected', 'closed', 'reverted')),
  kind TEXT CHECK (kind IN ('pos', 'skill', 'cert')),
  label TEXT,
  label_norm TEXT,
  lang TEXT,
  -- The country whose words these are (br, mx, us); a correction's listing region is finer.
  region TEXT,
  -- The token the change is about: the workers' choice, or the token of the label marked.
  token TEXT REFERENCES registry_tokens (token),
  -- The token the pipeline proposed for the string; NULL when it found none.
  proposed_token TEXT REFERENCES registry_tokens (token),
  -- mark_ambiguous: the label that decided wrongly; add_label, once applied: the label added.
  label_id TEXT,
  -- A generated batch: its source, generated:<layer version>:<lang>-<ISCO sub-major group>.
  batch TEXT,
  -- Clef's choice: the model, its probability and every option's (JSON).
  choice_model TEXT,
  probability REAL,
  probabilities TEXT NOT NULL DEFAULT '{}',
  rationale TEXT,
  -- The model that drafted the rationale; NULL when the plane wrote it from the counts.
  rationale_model TEXT,
  -- JSON: the counts the change rests on, and rule 3's checks with their numbers.
  counts TEXT NOT NULL DEFAULT '{}',
  checks TEXT NOT NULL DEFAULT '{}',
  -- Who ruled (the founder while the queue is young, decision 0120 ruling 3), and why.
  reviewer TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  applied_at INTEGER
);
CREATE INDEX registry_layer_changes_status ON registry_layer_changes (status, created_at);
CREATE INDEX registry_layer_changes_string ON registry_layer_changes (label_norm, lang, kind);
CREATE INDEX registry_layer_changes_batch ON registry_layer_changes (batch);

-- A label's state, over any label, ESCO's own included, so a misfiled ESCO label can be
-- marked without editing ESCO's row. No row is active. ambiguous: kept, a candidate in
-- retrieval, never deciding without a model; withdrawn: out of the exact-label shortcut
-- and the index (its batch was withdrawn, or the change that added it was reverted).
CREATE TABLE registry_label_states (
  label_id TEXT PRIMARY KEY REFERENCES registry_labels (label_id),
  state TEXT NOT NULL CHECK (state IN ('active', 'ambiguous', 'withdrawn')),
  change_id TEXT REFERENCES registry_layer_changes (id),
  updated_at INTEGER NOT NULL
);

-- Generated labels (source generated:<layer version>:<batch>) and corrected labels
-- (source correction:<change id>) are alternative labels in registry_labels, with the
-- region whose words they are: never preferred, never deciding without a model (decision
-- 0120, ruling 5). registry_labels_source (migration 0003) finds a batch to withdraw.
