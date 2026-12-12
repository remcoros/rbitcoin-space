#!/usr/bin/env python3
"""Crash the signer on either side of the journal commit and the node's acceptance."""

from contextlib import closing, contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import signal
import sqlite3
from threading import Thread

import faucet
import regtest as r


class Proxy(BaseHTTPRequestHandler):
    """Only forwards the signer's RPCs to this harness's disposable loopback node."""

    def log_message(self, *_):
        pass

    def interrupt(self, boundary):
        server = self.server
        if boundary != server.boundary or server.stopped:
            return False
        server.stopped = True
        server.wallet.process.kill()
        return True

    def do_POST(self):
        size = int(self.headers["Content-Length"])
        assert self.path == "/" and 0 < size <= 128 * 1024
        payload = self.rfile.read(size)
        request = json.loads(payload)
        if isinstance(request, list):
            assert all(q["method"] == "gettxout" for q in request)
            method = "gettxout"
        else:
            method = request["method"]
        assert method in {
            "getblockhash", "getblockchaininfo", "getmempoolinfo", "gettxout",
            "getmempoolcluster", "testmempoolaccept", "sendrawtransaction",
        }
        if method == "sendrawtransaction":
            assert request["params"] == [self.server.signed]
            if self.interrupt("before_send"):
                return
            self.server.sent.append(self.server.signed)

        # Preserve the node's exact decimal encoding and the signer's JSON-RPC IDs.
        headers = {"Authorization": self.headers["Authorization"], "Content-Type": "application/json"}
        with closing(HTTPConnection("127.0.0.1", self.server.port, timeout=5)) as node:
            node.request("POST", "/", payload, headers)
            reply = node.getresponse()
            body = reply.read()
        if method == "testmempoolaccept":
            verdict, = json.loads(body)["result"]
            assert verdict["allowed"]
            signed, = request["params"][0]
            server = self.server
            if server.signed is not None:
                assert signed == server.signed and verdict["txid"] == server.txid
            server.signed = signed
            server.txid = verdict["txid"]
            if self.interrupt("preflight"):
                return
        if method == "sendrawtransaction":
            assert json.loads(body)["result"] == self.server.txid
            if self.interrupt("accepted"):
                return
        self.send_response(reply.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def intercept(wallet, boundary):
    if r.rpc("getblockchaininfo")["chain"] != "regtest":
        raise RuntimeError("fault test requires a private regtest node")
    with HTTPServer(("127.0.0.1", 0), Proxy) as server:
        server.wallet = wallet
        server.boundary = boundary
        server.stopped = False
        server.port = r.port("rpc")
        server.signed = server.txid = None
        server.sent = []
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            wallet.start(rpc=f"http://127.0.0.1:{server.server_port}")
            yield server
        finally:
            wallet.stop()
            server.shutdown()
            thread.join()


def journal(wallet, proxy, committed):
    path = Path(wallet.cfg["wallet_dir"]) / "journal.sqlite"
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("SELECT txid, raw FROM payments").fetchall()
        assert rows == ([(proxy.txid, bytes.fromhex(proxy.signed))] if committed else [])
        assert db.execute("SELECT count(*) FROM inputs").fetchone() == (int(committed),)
        assert bool(db.execute("SELECT count(*) FROM change").fetchone()[0]) == committed


def crash(boundary):
    with faucet.test_wallet() as wallet, intercept(wallet, boundary) as proxy:
        try:
            wallet.claim(1)
        except (json.JSONDecodeError, ConnectionResetError):
            pass  # The socket closes before the HTTP reply reaches the interrupted signer.
        assert proxy.stopped and wallet.process.wait(timeout=10) == -signal.SIGKILL
        committed = boundary != "preflight"
        journal(wallet, proxy, committed)
        expected = [proxy.txid] if boundary == "accepted" else []
        assert r.rpc("getrawmempool") == expected

        wallet.start(enabled=False)
        assert wallet.admin("reconcile")["slots"] == int(committed)
        assert wallet.status(1)["eligible"] != committed
        assert r.rpc("getrawmempool") == expected
        wallet.start(enabled=True)
        assert wallet.admin("reconcile")["slots"] == int(committed)
        assert wallet.pay(1) == wallet.pay(1) == proxy.txid
        assert wallet.admin("status")["slots"] == 1
        assert len(wallet.status(1)["receipts"]) == 1
        assert proxy.sent == [proxy.signed]
        assert r.rpc("getrawmempool") == [proxy.txid]
        assert r.rpc("getrawtransaction", proxy.txid) == proxy.signed
        journal(wallet, proxy, True)
        print(f"{boundary} interruption recovered with one payment and one slot.", flush=True)


if __name__ == "__main__":
    for point in ["preflight", "before_send", "accepted"]:
        crash(point)
