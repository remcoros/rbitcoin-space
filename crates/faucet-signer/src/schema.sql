BEGIN IMMEDIATE;
CREATE TABLE identity(address TEXT PRIMARY KEY) STRICT;
CREATE TABLE payments(
    txid TEXT NOT NULL UNIQUE,
    raw BLOB NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('claim','split','sweep')),
    fee INTEGER NOT NULL,
    created INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','unresolved','submitted','confirmed')),
    submitted INTEGER,
    checked INTEGER NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0,
    restored TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry INTEGER NOT NULL DEFAULT 0,
    conflict INTEGER NOT NULL DEFAULT 0,
    request TEXT UNIQUE,
    account TEXT,
    amount INTEGER,
    CHECK((kind='claim')=(account IS NOT NULL)),
    CHECK((kind='claim')=(request IS NOT NULL)),
    CHECK((kind='claim')=(amount IS NOT NULL))
) STRICT;
CREATE INDEX receipts ON payments(account,created DESC);
CREATE INDEX slots ON payments(kind,state,submitted);
CREATE INDEX work ON payments(state,checked);
CREATE TABLE inputs(
    parent TEXT NOT NULL,
    vout INTEGER NOT NULL,
    value INTEGER NOT NULL,
    is_change INTEGER NOT NULL,
    child TEXT NOT NULL REFERENCES payments(txid),
    PRIMARY KEY(parent,vout)
) STRICT;
CREATE INDEX spent ON inputs(child);
CREATE TABLE change(
    parent TEXT NOT NULL REFERENCES payments(txid),
    vout INTEGER NOT NULL,
    value INTEGER NOT NULL,
    PRIMARY KEY(parent,vout)
) STRICT;
PRAGMA user_version=1;
COMMIT;
