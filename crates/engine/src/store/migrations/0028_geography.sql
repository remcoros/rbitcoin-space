-- Leave earlier observations unclassified. Address and port pairs never enter this table.
ALTER TABLE address_book_counts ADD COLUMN geography TEXT
    CHECK (geography IS NULL OR (observers IS NOT NULL AND length(CAST(geography AS BLOB)) <= 65536));
