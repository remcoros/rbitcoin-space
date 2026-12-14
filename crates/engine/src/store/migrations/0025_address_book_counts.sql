-- Only the latest observation in each quarter hour. No endpoint identifiers.
CREATE TABLE address_book_counts (
    bucket INTEGER PRIMARY KEY, -- Unix seconds divided by 900
    observed INTEGER NOT NULL, -- sample time in Unix seconds
    ipv4 INTEGER NOT NULL, -- distinct IPv4 endpoints in this node's address book
    ipv6 INTEGER NOT NULL, -- distinct IPv6 endpoints in the same book
    connected INTEGER NOT NULL CHECK (connected BETWEEN 0 AND ipv4 + ipv6) -- also connected outbound
) STRICT;
