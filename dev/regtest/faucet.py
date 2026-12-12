#!/usr/bin/env python3
"""Exercise the actual signer on a disposable rbitcoin chain. See docs/FAUCET.md."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time

import regtest as r

if not __debug__:
    raise SystemExit("Faucet tests require Python assertions. Remove -O and unset PYTHONOPTIMIZE.")

NODE = "ghcr.io/rbitcoin-org/rbitcoin:0.10.2@sha256:bfad0f290e20dfabf8b6402aeb8412a15bc8e1cbb8f842a2fe4542384662c04c"
ROOT = Path(__file__).resolve().parents[2]
SIGNER = ROOT / "target/debug/faucet-signer"
PAYOUT = 1_000_000


def endpoints():
    return dict(rpc=f"http://127.0.0.1:{r.port('rpc')}", esplora=f"http://127.0.0.1:{r.port('esplora')}")


def require_regtest():
    if r.rpc("getblockchaininfo")["chain"] != "regtest":
        raise RuntimeError("faucet test requires a private regtest node")


def rpc_socket(path, op, **args):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(12)
        sock.connect(path)
        sock.sendall(json.dumps(dict(op=op, **args)).encode() + b"\n")
        with sock.makefile("rb") as stream:
            return json.loads(stream.readline(65537))


def account(n):
    return f"{n:064x}"


class Wallet:
    def __init__(self, path):
        self.process = None
        self.path = path
        self.cookie = path / "cookie"
        self.cookie.write_text(f"{r.USER}:{r.PASSWORD}")
        self.env = dict(os.environ, FAUCET_REGTEST="1", FAUCET_SIGNER_CONFIG=str(path / "signer.json"))
        wallet = path / "wallet"
        wallet.mkdir()
        subprocess.run([SIGNER, "init", wallet], env=self.env, check=True)
        self.cfg = dict(
            enabled=True, maintenance=False, recovery=False, retired=False,
            payout=PAYOUT, limit=500, max_chain=8, max_fee_rate=10, max_fee=10_000,
            repeat_days=0, version="regtest", operator=None, wallet_dir=str(wallet),
            socket=str(path / "claim.sock"), admin_socket=str(path / "admin.sock"),
            cookie=str(self.cookie), **endpoints(),
        )

    def start(self, **overrides):
        self.stop()
        self.cfg.update(overrides)
        (self.path / "signer.json").write_text(json.dumps(self.cfg))
        self.started = time.monotonic()
        self.process = subprocess.Popen([SIGNER], env=self.env)
        for _ in range(120):
            if self.process.poll() is not None:
                raise RuntimeError(f"signer failed to start (exit {self.process.returncode})")
            try:
                return self.admin("status")
            except (FileNotFoundError, ConnectionRefusedError):
                time.sleep(0.05)
        raise TimeoutError("no response from signer")

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
                raise

    def admin(self, op, **kwargs):
        if op != "status":
            kwargs.setdefault("version", self.cfg["version"])
        return rpc_socket(self.cfg["admin_socket"], op, **kwargs)

    def status(self, n=None):
        code = None if n is None else account(n)
        return rpc_socket(self.cfg["socket"], "status", account=code)["status"]

    def claim(self, n, **kwargs):
        args = dict(account=account(n), id=f"{n:032x}", address=self.destination, version="regtest")
        args.update(kwargs)
        return rpc_socket(self.cfg["socket"], "claim", **args)

    def pay(self, n, **kwargs):
        reply = self.claim(n, **kwargs)
        receipt = reply.get("receipt")
        assert receipt and receipt["state"] == "submitted" and receipt["amount"] == PAYOUT, reply
        return receipt["txid"]

    def deposit(self, amount):
        script = bytes.fromhex(r.rpc("validateaddress", self.address)["scriptPubKey"])
        return r.broadcast(r.take_coins(), [(script, amount)], 2)


@contextmanager
def test_wallet():
    # Ignore all inherited compose settings and never reuse an existing project.
    os.environ.update(REGTEST_PROJECT="faucet-" + secrets.token_hex(10), REGTEST_IMAGE=NODE)
    r._ports.clear()
    with tempfile.TemporaryDirectory() as work, ExitStack() as cleanup:
        # Always remove our chain, even if the signer fails to shut down.
        cleanup.callback(r._ports.clear)
        cleanup.callback(r.compose, "down", "-v")
        r.cmd_up(None)
        require_regtest()
        for _ in range(4):
            r.mine(27)
        wallet = Wallet(Path(work))
        cleanup.callback(wallet.stop)
        initial = wallet.start()
        assert initial["node_ready"], initial
        wallet.address = initial["address"]
        assert wallet.address.startswith("bcrt1")
        # The harness mines to a native SegWit script whose witness it knows.
        coinbase = r.take_coins()[0][0]
        wallet.destination = r.esplora(f"/tx/{coinbase}")["vout"][0]["scriptpubkey_address"]
        wallet.deposit(50_000_000)
        assert wallet.claim(1)["problem"] == "unfunded"
        assert wallet.admin("status")["slots"] == 0
        r.mine(1)
        funded = wallet.admin("reconcile")
        assert funded["spendable"] == 50_000_000, funded
        yield wallet


def recover(w):
    first, second = w.pay(1), w.pay(2)
    assert w.pay(1) == first
    assert w.claim(1, id="f" * 32)["problem"] == "ineligible"
    tx = r.esplora(f"/tx/{second}")
    assert tx["vin"][0]["txid"] == first
    assert tx["vin"][0]["prevout"]["scriptpubkey_address"] != w.destination
    assert len(r.esplora(f"/tx/{first}")["vout"]) > 2
    assert w.status(2)["receipts"][0]["txid"] == second
    assert not w.status(3)["receipts"] and not w.status()["receipts"]
    assert w.admin("status")["slots"] == 2

    # Rebuild just the mined chain on a fresh private node. Neither the parent
    # nor its child is in this node's mempool.
    w.stop()
    blocks = [r.rpc("getblock", r.rpc("getblockhash", n), 0)
              for n in range(1, r.rpc("getblockcount") + 1)]
    r._ports.clear()
    r.cmd_reset(None)
    require_regtest()
    for block in blocks:
        assert r.rpc("submitblock", block) is None
    assert not r.rpc("getrawmempool")
    w.start(enabled=False, recovery=True, **endpoints())
    assert w.admin("reconcile", version="stale").get("error") == "stale"
    restored = w.admin("reconcile")
    assert restored["slots"] == 2 and restored["recovery_remaining"] == 0
    assert not r.rpc("getrawmempool")
    assert w.claim(3)["problem"] == "recovery"
    w.start(enabled=True, recovery=False)
    assert w.admin("reconcile")["slots"] == 2
    assert set(r.rpc("getrawmempool")) == {first, second}
    assert w.pay(1) == first and w.pay(2) == second
    print("Two chained payments recovered with identical transaction IDs and two slots.", flush=True)
    return first


def check_nine_claims(w, *, confirmed):
    # A pass revisits at most four confirmed payments. A periodic poll can
    # change which four are next, so wait for the full set before checking each.
    deadline = time.monotonic() + 15
    while True:
        result = w.admin("reconcile")
        assert result["slots"] == 9, result
        if result["confirmed"] == (9 if confirmed else 0):
            break
        if time.monotonic() >= deadline:
            raise TimeoutError(f"receipts did not reach confirmed={confirmed}: {result}")
        time.sleep(0.25)
    for n in range(1, 10):
        receipt, = w.status(n)["receipts"]
        assert (receipt["state"] == "confirmed") == confirmed, (n, receipt)


def branches(w, first):
    # A recipient independently spends a payout, increasing the live cluster by one.
    parent = r.esplora(f"/tx/{first}")
    vout = next(i for i, out in enumerate(parent["vout"]) if out["scriptpubkey_address"] == w.destination)
    assert parent["vout"][vout]["value"] == PAYOUT
    r.broadcast([(first, vout, r.MINER, PAYOUT)], [(r.P2WPKH, 10_000)], 2)
    assert r.rpc("getmempoolcluster", first)["txcount"] == 3
    for n in range(3, 9):
        w.pay(n)
    assert r.rpc("getmempoolcluster", first)["txcount"] == 9
    assert w.claim(9)["problem"] == "waiting"
    assert w.status(9)["eligible"]
    deposit = w.deposit(3_000_000)
    assert w.claim(9)["problem"] == "waiting"
    # Confirm this deposit alone, leaving the full cluster untouched.
    r.rpc("generateblock", "raw(51)", [deposit])
    ninth = r.esplora(f"/tx/{w.pay(9)}")
    assert ninth["vin"][0]["txid"] == deposit
    assert w.admin("status")["slots"] == 9
    tip = r.mine(1)[0]
    check_nine_claims(w, confirmed=True)
    r.rpc("invalidateblock", tip)
    check_nine_claims(w, confirmed=False)
    r.rpc("reconsiderblock", tip)
    check_nine_claims(w, confirmed=True)
    assert w.status()["state"] == "ready"
    print("Eight payments shared one limit. An unrelated deposit, confirmation and reorg passed.", flush=True)


def controls(w):
    w.start(limit=10, operator=account(1))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda n: w.claim(n, account=account(1)), [10, 11]))
    assert sum(bool(reply["receipt"]) for reply in results) == 1, results
    assert sum(reply["problem"] == "limit" for reply in results) == 1
    assert w.admin("status")["slots"] == 10
    assert w.status(11)["eligible"]
    w.start(enabled=False)
    assert w.claim(12)["problem"] == "paused"
    assert w.admin("preview", destination=w.destination).get("error")
    r.mine(1)
    assert w.admin("reconcile")["confirmed"] == 10
    w.stop()
    # Copy only this throwaway wallet, with the signer stopped.
    backup = w.path / "backup"
    shutil.copytree(w.cfg["wallet_dir"], backup)
    w.start(wallet_dir=str(backup), recovery=True)
    assert w.admin("reconcile")["address"] == w.address
    assert w.status(1)["receipts"] and w.admin("status")["slots"] == 10
    assert w.admin("preview", destination=w.destination).get("error")
    w.start(recovery=False, retired=True)
    assert w.status()["return_address"] is None
    old = w.admin("preview", destination=w.destination)
    w.deposit(2_000_000)
    r.mine(1)
    assert w.admin("sweep", token=old["token"]).get("error") == "stale"
    preview = w.admin("preview", destination=w.destination)
    sweep = w.admin("sweep", token=preview["token"])
    assert w.admin("sweep", token=preview["token"]).get("error")
    tx = r.esplora("/tx/" + sweep["txid"])
    assert tx["fee"] == preview["fee"] <= w.cfg["max_fee"]
    assert len(tx["vout"]) == 1 and tx["vout"][0]["value"] == preview["amount"]
    assert tx["vout"][0]["scriptpubkey_address"] == w.destination
    assert w.admin("status")["slots"] == 10
    print("Concurrent last slot, operator repeat, paused restore and confirmed retirement passed.", flush=True)


def maintenance(w):
    # A standalone split is only allowed after the normal payout path has had
    # a minute to split its own change. Check the real timer and fee on-chain.
    w.start(maintenance=True)
    while True:
        mempool = r.rpc("getrawmempool")
        elapsed = time.monotonic() - w.started
        if elapsed > 85:
            raise TimeoutError("no reserve split")
        if mempool:
            assert elapsed >= 60, f"early reserve split after {elapsed:.2f} seconds"
            [split] = mempool
            break
        time.sleep(1)
    tx = r.esplora(f"/tx/{split}")
    assert len(tx["vout"]) == 8
    assert 0 < tx["fee"] <= w.cfg["max_fee"]
    assert tx["fee"] <= ((tx["weight"] + 3) // 4) * w.cfg["max_fee_rate"]
    assert w.admin("status")["slots"] == 0
    assert r.esplora(f"/tx/{w.pay(1)}")["vin"][0]["txid"] == split
    assert w.admin("status")["slots"] == 1
    r.mine(1)
    assert w.admin("reconcile")["confirmed"] == 2
    print("Automatic reserve split paid its own fee and used no claim slot.", flush=True)


def daily_limit(w):
    # Exercise the default budget with distinct journal entries and real transactions.
    w.deposit(600_000_000)
    r.mine(1)
    paid = set()
    for n in range(1, 501):
        txid = w.pay(n)
        assert txid not in paid
        paid.add(txid)
        if n % 8 == 0:
            r.mine(1)
        if n % 100 == 0:
            print(f"{n} unique submissions.", flush=True)
    assert w.claim(501)["problem"] == "limit"
    assert w.status(501)["eligible"]
    r.mine(1)
    assert w.start()["slots"] == 500
    assert w.claim(501)["problem"] == "limit"
    assert w.pay(500) in paid
    assert not r.rpc("getrawmempool")
    print("Claim 501 was refused without consuming eligibility, including after restart.", flush=True)


def wrong_chain(w):
    # Run the production network checks against the same isolated regtest.
    w.stop()
    w.env.pop("FAUCET_REGTEST")
    wallet = w.path / "testnet5"
    wallet.mkdir()
    subprocess.run([SIGNER, "init", wallet], env=w.env, check=True)
    status = w.start(wallet_dir=str(wallet), enabled=True, retired=False)
    assert status["address"].startswith("tb1p")
    assert not status["node_ready"] and not status["can_enable"]
    assert status["slots"] == 0 and status["spendable"] is None
    print("The Testnet5 signer refused the local regtest node.", flush=True)


if __name__ == "__main__":
    exercises = {"--maintenance": maintenance, "--limit": daily_limit}
    if sys.argv[1:]:
        if len(sys.argv) != 2 or sys.argv[1] not in exercises:
            sys.exit("usage: faucet.py [--maintenance | --limit]")
        with test_wallet() as wallet:
            exercises[sys.argv[1]](wallet)
        sys.exit(0)
    with test_wallet() as wallet:
        wallet.cookie.write_text("test:rotated")
        assert wallet.admin("reconcile").get("error")
        wallet.cookie.write_text(f"{r.USER}:{r.PASSWORD}")
        assert wallet.admin("reconcile")["node_ready"]
        assert wallet.claim(1, address=wallet.address)["problem"] == "invalid_address"
        assert wallet.claim(1, version="obsolete")["problem"] == "stale"
        branches(wallet, recover(wallet))
        controls(wallet)
        wrong_chain(wallet)
