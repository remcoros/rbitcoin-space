-- Only the last observation in each five-minute interval survives a restart.
CREATE TABLE peer_counts (
    bucket INTEGER PRIMARY KEY, -- Unix seconds divided by 300
    observed INTEGER NOT NULL, -- sample time in Unix seconds
    inbound INTEGER NOT NULL, -- sessions initiated by peers
    outbound INTEGER NOT NULL -- sessions initiated by our node
) STRICT;
