-- One opt-in, current-day checkpoint. The key lives outside the database.
CREATE TABLE peer_sampling_window (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    binding BLOB NOT NULL CHECK (length(binding) = 32),
    first INTEGER NOT NULL CHECK (first >= 0),
    minutes BLOB NOT NULL CHECK (length(minutes) = 192),
    ipv4 INTEGER NOT NULL CHECK (ipv4 >= 0),
    ipv6 INTEGER NOT NULL CHECK (ipv6 >= 0 AND ipv4 + ipv6 <= 65536)
) STRICT;

CREATE TABLE peer_sampling_endpoints (
    tag BLOB PRIMARY KEY CHECK (length(tag) = 32),
    ipv4 INTEGER NOT NULL CHECK (ipv4 IN (0, 1)),
    client TEXT NOT NULL CHECK (client IN ('Bitcoin Core','Bitcoin Knots','btcd','rbitcoin','Other','Unknown'))
) STRICT, WITHOUT ROWID;
