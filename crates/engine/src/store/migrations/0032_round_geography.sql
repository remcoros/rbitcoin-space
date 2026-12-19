-- Where a round's reached IPv4 and IPv6 endpoints are (docs/STORE.md, "network_rounds"). Counts by
-- country and by network from the bundled databases: no address enters this column. NULL for a
-- round kept before this column, or when the databases could not be read.
ALTER TABLE network_rounds ADD COLUMN geography TEXT
    CHECK (geography IS NULL OR length(CAST(geography AS BLOB)) <= 65536);
