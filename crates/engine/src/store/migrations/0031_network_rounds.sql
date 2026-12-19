-- One row for each finished round of the network observer (docs/OBSERVER.md). Counts only: no
-- address, port or user agent text enters this table.
CREATE TABLE network_rounds (
    started INTEGER PRIMARY KEY CHECK (started >= 0), -- Unix seconds the round began
    seconds INTEGER NOT NULL CHECK (seconds >= 0), -- how long it ran
    complete INTEGER NOT NULL CHECK (complete IN (0, 1)), -- 0: its time ran out, so the counts are a floor
    truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)), -- 1: it heard of more endpoints than a round keeps
    reached INTEGER NOT NULL CHECK (reached >= 0), -- endpoints that completed the handshake, all families
    v2 INTEGER NOT NULL CHECK (v2 BETWEEN 0 AND reached), -- of those, the ones spoken to over BIP 324
    families TEXT NOT NULL CHECK (length(CAST(families AS BLOB)) <= 4096), -- JSON: the counts of each address family
    versions TEXT NOT NULL CHECK (length(CAST(versions AS BLOB)) <= 65536) -- JSON: software and protocol rankings
) STRICT;
