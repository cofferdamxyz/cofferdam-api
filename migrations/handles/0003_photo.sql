-- The handle photo (the founder, 2026-12-02): a privacy setting apart from
-- "Let people find me" (rule 6), off by default. While on, anyone who types the
-- handle exactly (the app's Send or Search) sees the holder's photo blurred.
-- The plane keeps only the 16 x 16 JPEG the app already makes for its profile
-- card (cofferdam-app `src/lib/profile/avatar.ts`, THUMB_SIZE 16, THUMB_MAX_BYTES
-- 2048), base64 with no `data:` prefix and no metadata segment, never a clear
-- photo; 0001's "no avatar" now reads "no avatar but this blurred copy, only
-- while its holder shows it". NULL is off. A release, a rename's old label and the quarantine clear
-- it with discovery.
ALTER TABLE handles ADD COLUMN photo TEXT CHECK (photo IS NULL OR length(photo) BETWEEN 4 AND 2732);

-- `/:label/photo` is a route word: no one may hold the label, as `addresses` (0002).
INSERT INTO reserved_labels (label, reason) VALUES ('photo', 'route') ON CONFLICT (label) DO NOTHING;
