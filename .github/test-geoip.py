"""Exercise the publisher page and compressed download without a network."""

import gzip
import hashlib
import io
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


class Edition(unittest.TestCase):
    @patch("urllib.request.urlopen")
    def test_verifies_the_mmdb_digest_before_accepting_a_download(self, open_url):
        database = runpy.run_path(str(Path(__file__).with_name("update-geoip.py")))["database"]
        raw = b"test\xab\xcd\xefMaxMind.com"
        link = "https://download.db-ip.com/free/dbip-country-lite-2026-12.mmdb.gz"
        page = f"""<dt>SHA1SUM</dt><dd>{'0' * 40}</dd>
            <dt>SHA1SUM</dt><dd class="small">{hashlib.sha1(raw).hexdigest()}</dd>
            <a href="{link}">MMDB</a>""".encode()
        open_url.side_effect = [
            io.BytesIO(page), io.BytesIO(gzip.compress(raw)),
            io.BytesIO(page), io.BytesIO(gzip.compress(b"changed" + raw)),
            io.BytesIO(page),
        ]
        self.assertEqual(database("country", "2026-12"), raw)
        with self.assertRaisesRegex(ValueError, "digest"):
            database("country", "2026-12")
        with self.assertRaisesRegex(ValueError, "not published"):
            database("country", "2027-01")


if __name__ == "__main__":
    unittest.main()
