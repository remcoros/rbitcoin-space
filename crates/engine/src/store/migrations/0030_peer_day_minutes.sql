-- Before this migration only complete UTC days were saved.
ALTER TABLE peer_days ADD COLUMN minutes INTEGER NOT NULL DEFAULT 1440
    CHECK (minutes BETWEEN 1 AND 1440);
