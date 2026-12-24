-- Distinct outbound IP endpoints in complete UTC days only.
CREATE TABLE peer_days (
    start INTEGER PRIMARY KEY,
    ipv4 INTEGER NOT NULL,
    ipv6 INTEGER NOT NULL
) STRICT;
