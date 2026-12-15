"""Fetch one DB-IP Lite edition and verify both MMDBs before writing either."""

from datetime import datetime, timezone
import gzip
import hashlib
import io
from pathlib import Path
import re
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1] / "data" / "geoip"
LIMIT = 32 * 1024 * 1024


def fetch(url: str) -> bytes:
    request = Request(url, headers={"User-Agent": "rbitcoin.space DB-IP Lite updater"})
    with urlopen(request, timeout=45) as response:
        data = response.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError("oversize download")
    return data


def database(kind: str, edition: str) -> bytes:
    page = fetch(f"https://db-ip.com/db/download/ip-to-{kind}-lite").decode()
    url = f"https://download.db-ip.com/free/dbip-{kind}-lite-{edition}.mmdb.gz"
    before, link, _ = page.partition(url)
    if not link:
        raise ValueError(f"DB-IP has not published {url}")
    # DB-IP publishes SHA1SUM over the uncompressed file immediately before its link.
    sums = re.findall(r"SHA1SUM</dt>\s*<dd[^>]*>([0-9a-f]{40})</dd>", before)
    if not sums:
        raise ValueError(f"missing {kind} digest")
    with gzip.GzipFile(fileobj=io.BytesIO(fetch(url))) as archive:
        raw = archive.read(LIMIT + 1)
    if not raw or len(raw) > LIMIT or hashlib.sha1(raw).hexdigest() != sums[-1]:
        raise ValueError(f"invalid {kind} database or digest")
    if b"\xab\xcd\xefMaxMind.com" not in raw[-131072:]:
        raise ValueError("missing MMDB metadata")
    return raw


def main() -> None:
    edition = datetime.now(timezone.utc).strftime("%Y-%m")
    files = {f"{kind}.mmdb": database(kind, edition) for kind in ("asn", "country")}
    checksums = ""
    for name, raw in files.items():
        checksums += f"{hashlib.sha256(raw).hexdigest()}  {name}\n"
        (ROOT / name).write_bytes(raw)
    (ROOT / "SHA256SUMS").write_text(checksums)
    (ROOT / "EDITION").write_text(edition + "\n")
    print(edition)


if __name__ == "__main__":
    main()
