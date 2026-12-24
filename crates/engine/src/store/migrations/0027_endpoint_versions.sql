-- Older snapshots have no version measurements, even if they have coverage.
ALTER TABLE address_book_counts ADD COLUMN versions TEXT
    CHECK (versions IS NULL OR (observers IS NOT NULL AND length(versions) <= 1024));
