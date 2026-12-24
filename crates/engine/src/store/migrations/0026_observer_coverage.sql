-- Legacy samples have no observation of the combined network.
ALTER TABLE address_book_counts ADD COLUMN observers INTEGER;
ALTER TABLE address_book_counts ADD COLUMN reporting INTEGER;
ALTER TABLE address_book_counts ADD COLUMN known INTEGER;
ALTER TABLE address_book_counts ADD COLUMN reached_v4 INTEGER;
ALTER TABLE address_book_counts ADD COLUMN reached_v6 INTEGER;
ALTER TABLE address_book_counts ADD COLUMN shared INTEGER;
ALTER TABLE address_book_counts ADD COLUMN matched INTEGER
    CHECK (observers IS NULL OR (
        observers BETWEEN 1 AND 8 AND reporting BETWEEN 1 AND observers
        AND known >= ipv4 + ipv6 AND reached_v4 >= 0 AND reached_v6 >= 0
        AND shared BETWEEN 0 AND reached_v4 + reached_v6
        AND matched BETWEEN connected AND min(known, reached_v4 + reached_v6)
    ));
