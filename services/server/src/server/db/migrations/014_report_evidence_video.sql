-- A report can hand in a video whole: the largest file a report carries is
-- now 64 MiB (evidence.rs), plus the header, HQC ciphertext, pointer and AEAD
-- tag, so every file HQChat sends can be checked against the upload log.

ALTER TABLE reports
  DROP CONSTRAINT reports_media_evidence_check,
  ADD CONSTRAINT reports_media_evidence_check
    CHECK (media_evidence IS NULL OR length(media_evidence) <= 67174400);
