#!/usr/bin/env python3
"""Check an already built production image locally, with no external node or OAuth traffic."""

import http.client
import json
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def check(image, path):
    key = secrets.token_hex(32)
    socket = "/run/faucet/claims.sock"
    shared = dict(version="image-test", socket=socket, payout=1_000_000, repeat_days=0)
    dirs = {name: path / name for name in ("web", "signer", "claims", "admin", "wallet")}
    for directory in dirs.values():
        directory.mkdir()
        # The private temporary parent is mode 0700. Use a disposable bind mount
        # writable by the image's non-root uid without changing host ownership.
        directory.chmod(0o777)
    web = dict(shared, origin=None, proxy=None, identity_key=key, min_age_months=6)
    signer = dict(shared, enabled=False, recovery=False, retired=False,
                  maintenance=True, wallet_dir="/wallet", admin_socket="/admin/admin.sock",
                  limit=500, max_chain=8, max_fee_rate=10, max_fee=10_000,
                  rpc="http://127.0.0.1:1", cookie="/settings/.cookie", esplora="http://127.0.0.1:1")
    (dirs["web"] / "web.json").write_text(json.dumps(web))
    (dirs["signer"] / "signer.json").write_text(json.dumps(signer))
    (dirs["signer"] / ".cookie").write_text("unused:unused")

    binary = "/usr/local/bin/faucet-signer"
    mount = f"{dirs['wallet']}:/wallet"
    docker("run", "--rm", "--network=none", "-v", mount, "--entrypoint", binary, image, "init", "/wallet")
    ids = []
    try:
        private = docker("run", "-d", "--network=none", "--read-only", "--no-healthcheck",
                         "-v", mount, "-v", f"{dirs['claims']}:/run/faucet",
                         "-v", f"{dirs['admin']}:/admin", "-v", f"{dirs['signer']}:/settings:ro",
                         "-e", "FAUCET_SIGNER_CONFIG=/settings/signer.json", "--entrypoint", binary, image)
        ids.append(private)
        variables = dict(FAUCET_CONFIG="/settings/web.json", BROADCAST_ENABLED="false",
                         SITE_NAME="testnet5.info", LOG_REQUESTS="off", LISTEN_ADDR="[::]:8080",
                         TESTNET5_RPC_HOST="127.0.0.1", TESTNET5_RPC_PORT="1",
                         TESTNET5_RPC_USER="unused", TESTNET5_RPC_PASSWORD="unused",
                         TESTNET5_ESPLORA_URL="http://127.0.0.1:1", TESTNET5_ELECTRUM_ADDR="127.0.0.1:1")
        env = [flag for k, v in variables.items() for flag in ("-e", f"{k}={v}")]
        public = docker("run", "-d", "--read-only", "-p", "127.0.0.1::8080",
                        "-v", f"{dirs['claims']}:/run/faucet:ro", "-v", f"{dirs['web']}:/settings:ro",
                        *env, image)
        ids.append(public)
        meta = json.loads(docker("inspect", public))[0]
        assert meta["Config"]["User"] == "65532:65532"
        assert {m["Destination"] for m in meta["Mounts"]} == {"/settings", "/run/faucet"}
        assert all(not m["RW"] for m in meta["Mounts"])
        port = int(docker("port", public, "8080/tcp").rsplit(":", 1)[1])

        def get(target, status=200):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", target)
            response = conn.getresponse()
            body = response.read()
            conn.close()
            assert response.status == status, (target, response.status)
            return response.headers, body

        for _ in range(100):
            try:
                get("/healthz")
                break
            except (OSError, http.client.HTTPException):
                time.sleep(0.1)
        assert get("/", 307)[0]["Location"] == "/testnet5/"
        assert get("/faucet", 307)[0]["Location"] == "/testnet5/faucet"
        assert b"testnet5.info" in get("/testnet5/faucet")[1]
        cfg = json.loads(get("/app/config")[1])
        assert cfg["networks"] == ["testnet5"] and cfg["faucet"] and not cfg["broadcast"]
        endpoint = "/testnet5/app/faucet"
        headers, body = get(endpoint)
        assert key.encode() not in body and headers["Cache-Control"] == "private, no-store"
        info = json.loads(body)
        status = info["status"]
        assert status["state"] == "paused" and status["return_address"].startswith("tb1p"), info
        assert status["balance"] is None and status["payout"] == 1_000_000
        assert info["secure"] is False and info["csrf"] is None
        assert not info["providers"] and not status["receipts"]
        assert (dirs["admin"] / "admin.sock").is_socket()
        docker("stop", private)
        assert json.loads(get(endpoint)[1])["status"]["state"] == "unavailable"
        assert get("/testnet5/")[1] and get("/healthz")[1]
        print("Isolated mounts, disabled spending, status and signer outage checked.")
    finally:
        if ids:
            docker("rm", "-f", *ids)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as work:
        check(sys.argv[1], Path(work))
