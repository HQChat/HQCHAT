-- A reported file, handed in with its report. The reporter's app seals the
-- file it received, exactly as it decrypted, and the file's pointer to the
-- operator's moderation key (HQC, with a key id); this server stores bytes it
-- cannot read. The operator downloads them through the admin tunnel and opens
-- them offline, where the pointer's secret reseals the file into the blob
-- whose hash media_uploads logged: a match shows who uploaded exactly this.
--
-- The bound is the largest file a report carries (16 MiB) plus the header,
-- HQC ciphertext, pointer and AEAD tag. It lapses with the report.

ALTER TABLE reports
  ADD COLUMN media_evidence bytea CHECK (media_evidence IS NULL OR length(media_evidence) <= 16842752);
