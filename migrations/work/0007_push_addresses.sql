-- One notifications pipeline (workspace decision 0131): the sealed push address a phone gave for a listing or a job
-- request, which only the push relay can open (it names no token, platform or person). The plane keeps it beside the
-- record the event belongs to and nowhere else: a listing's goes with the listing (Looking for work off), a job's is
-- cleared when the job ends. `reminded_at` marks the award reminder sent once, two hours before the choice ends.

ALTER TABLE listings ADD COLUMN push TEXT;
ALTER TABLE job_requests ADD COLUMN push TEXT;
ALTER TABLE job_requests ADD COLUMN reminded_at INTEGER;
