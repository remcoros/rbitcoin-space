#!/usr/bin/env python3
"""Keep Shrincsnet busy with Hashstone spends of many kinds: a few dozen for every block.

It pays itself: every output is a new coin of its own, so one faucet claim lasts days. README.md
beside this file says how to run it.
"""

import base64
import functools
import hashlib
import http.client
import json
import math
import os
import random
import secrets
import sys
import time
import urllib.error
import urllib.request
from collections import deque
from datetime import UTC, datetime

# The reference signers and serializers of the network's own node; the Dockerfile puts them here.
from test_framework import p521, segwit_addr
from test_framework.crypto import shrincs
from test_framework.key import TaggedHash, compute_xonly_pubkey, sign_schnorr, tweak_add_pubkey
from test_framework.messages import COutPoint, CTransaction, CTxIn, CTxInWitness, CTxOut, ser_string
from test_framework.script import (
    CScript,
    OP_CHECKSIG,
    OP_CHECKSIGADD,
    OP_EQUALVERIFY,
    OP_NUMEQUAL,
    OP_SHA256,
    TaprootSignatureHash,
)

FAUCET = "https://faucet.shrincsnet.com/api/"
CLAIM_SATS = 100_000_000  # the most one claim gives
CLAIM_EVERY = 1800  # seconds; the faucet allows one claim in 15 minutes
POOL = 200  # coins to keep
ROOM = 500_000  # vB waiting, half a block, from which we leave the room to others
LEAF_C2 = 0xC2
KEY_VERSION = {"secp256k1": 0, "shrincs": 3, "fallback": 3, "p521": 4}
# No one knows this point's private key (BIP 341), so a Taproot coin has only its script path.
NUMS = bytes.fromhex("50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0")
# Stateful SHRINCS signatures a key makes before the next key: each position may sign only once.
POSITIONS = 100


def log(*words):
    print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), *words, flush=True)


# --- Keys and signatures -----------------------------------------------------------------------

# A signature needs hashes of the whole tree above it: keep a key's tree while its positions last.
shrincs.fxmss_node = functools.lru_cache(5000)(shrincs.fxmss_node)


@functools.lru_cache(1)
def p521_table():
    """i * 16**j * G for i in 1..15: the reference's own multiplication takes half a second."""
    table, g = [], p521.G
    for _ in range(131):
        row, q = [], None
        for _ in range(15):
            q = p521.point_add(q, g)
            row.append(q)
        table.append(row)
        g = p521.point_add(q, g)
    return table


def p521_mul_g(k):
    point = None  # Jacobian, so only the last step inverts
    for row in p521_table():
        digit, k = k & 15, k >> 4
        if not digit:
            continue
        qx, qy = row[digit - 1]
        if point is None:
            point = (qx, qy, 1)
            continue
        x, y, z = point
        zz = z * z % p521.P
        h, r = (qx * zz - x) % p521.P, (qy * zz * z - y) % p521.P
        hh = h * h % p521.P
        hhh, v = hh * h % p521.P, x * hh % p521.P
        x3 = (r * r - hhh - 2 * v) % p521.P
        point = (x3, (r * (v - x3) - y * hhh) % p521.P, z * h % p521.P)
    x, y, z = point
    inverse = pow(z, -1, p521.P)
    return x * inverse**2 % p521.P, y * inverse**3 % p521.P


class Keys:
    """Every key comes from one seed. A key is named [scheme, number]."""

    def __init__(self, seed):
        self.seed = seed
        self.pair = functools.lru_cache(1000)(self._pair)

    def _secret(self, name, size):
        return hashlib.shake_256(self.seed + name.encode()).digest(size)

    def _pair(self, scheme, number):
        if scheme == "secp256k1":
            secret = self._secret(f"secp256k1 {number}", 32)
            return secret, compute_xonly_pubkey(secret)[0]
        if scheme == "p521":
            d = p521.int_from_bytes(self._secret(f"p521 {number}", 80)) % (p521.N - 1) + 1
            return p521.bytes_from_int(d), p521.encode_point(p521_mul_g(d))
        depth = 1 if scheme == "fallback" else POSITIONS
        return shrincs.shrincs_keygen(self._secret(f"{scheme} {number}", 48), bytes([0, depth]))

    def _key(self, scheme, number):
        return self.pair(scheme, number // POSITIONS if scheme == "shrincs" else number)

    def public(self, key):
        return self._key(*key)[1]

    def sign(self, key, message):
        scheme, number = key
        secret, public = self._key(scheme, number)
        if scheme == "secp256k1":
            return sign_schnorr(secret, message)
        if scheme == "p521":
            mask = p521.expand("schnorr/aux", p521.SIZE, secrets.token_bytes(32))
            masked = bytes(a ^ b for a, b in zip(secret, mask))
            k = p521.hash_to_scalar("schnorr/nonce", masked, public, message)
            r = p521.encode_point(p521_mul_g(k))
            s = k + p521.challenge(r, public, message) * p521.int_from_bytes(secret)
            return r + p521.bytes_from_int(s % p521.N)
        position = number % POSITIONS if scheme == "shrincs" else None
        return shrincs.shrincs_sign(message, b"bitcoin/tapscript", secret, position, None)


def signature_size(key):
    scheme, number = key
    if scheme != "shrincs":
        return {"secp256k1": 64, "p521": 132, "fallback": 5777}[scheme]
    depth = number % POSITIONS + 1
    return 531 + math.ceil(min(depth, 32) / 8) + 16 * depth


# --- Coins ---------------------------------------------------------------------------------------


def new_lock(state):
    """What a new coin needs to be spent: its keys, of which the first `sign` sign, and its tree."""

    def key(scheme):
        if scheme != "shrincs":
            return [scheme, random.randrange({"fallback": 20}.get(scheme, 200))]
        state["positions"] += 1
        return [scheme, state["positions"] - 1]

    kind = random.choices(["shrincs", "p521", "fallback", "secp256k1", "mixed"], [45, 25, 4, 2, 24])[0]
    if kind == "mixed":
        schemes = random.sample(["shrincs", "p521", "secp256k1"], random.choice([2, 3]))
    else:
        schemes = [kind]
    return {
        "keys": [key(s) for s in schemes],
        "sign": min(len(schemes), random.choice([2, 3])),
        "siblings": [secrets.token_hex(32) for _ in range(random.choice([0, 1, 1, 2, 3]))],
        "taproot": random.random() < 0.2,
        "preimage": secrets.token_hex(32) if random.random() < 0.05 else None,
    }


def leaf(keys, lock):
    """The coin's script, its control block and its scriptPubKey."""
    ops = []
    if lock["preimage"]:
        ops += [OP_SHA256, hashlib.sha256(bytes.fromhex(lock["preimage"])).digest(), OP_EQUALVERIFY]
    for i, key in enumerate(lock["keys"]):
        ops += [keys.public(key), OP_CHECKSIGADD if i else OP_CHECKSIG]
    if len(lock["keys"]) > 1:
        ops += [lock["sign"], OP_NUMEQUAL]
    script = bytes(CScript(ops))
    node, path = TaggedHash("TapLeaf", bytes([LEAF_C2]) + ser_string(script)), b""
    for sibling in map(bytes.fromhex, lock["siblings"]):
        node = TaggedHash("TapBranch", min(node, sibling) + max(node, sibling))
        path += sibling
    if not lock["taproot"]:
        return script, bytes([LEAF_C2 | 1]) + path, b"\x52\x20" + node
    output, odd = tweak_add_pubkey(NUMS, TaggedHash("TapTweak", NUMS + node))
    return script, bytes([LEAF_C2 | odd]) + NUMS + path, b"\x51\x20" + output


def spend(state, keys, coins, count):
    """Sign a transaction of `coins` to `count` new coins of ours."""
    leaves = [leaf(keys, c["lock"]) for c in coins]
    locks = [new_lock(state) for _ in range(count)]
    scripts = [leaf(keys, lock)[2] for lock in locks]
    tx = CTransaction()
    tx.version = 2
    tx.vin = [CTxIn(COutPoint(int(c["txid"], 16), c["vout"]), nSequence=0xFFFFFFFD) for c in coins]
    tx.wit.vtxinwit = [CTxInWitness() for _ in coins]

    def fill(make_signature):
        for i, (coin, (script, control, _)) in enumerate(zip(coins, leaves)):
            lock = coin["lock"]
            stack = [
                make_signature(i, key) if n < lock["sign"] else b"" for n, key in enumerate(lock["keys"])
            ][::-1]
            if lock["preimage"]:
                stack.append(bytes.fromhex(lock["preimage"]))
            tx.wit.vtxinwit[i].scriptWitness.stack = stack + [script, control]

    tx.vout = [CTxOut(0, s) for s in scripts]
    fill(lambda _, key: bytes(signature_size(key)))
    # Never over 1 sat/vB, so anyone who pays more is mined first.
    fee = math.ceil(tx.get_vsize() * random.randrange(20, 101) / 100)
    each, rest = divmod(sum(c["sats"] for c in coins) - fee, count)
    tx.vout = [CTxOut(each + (rest if i == 0 else 0), s) for i, s in enumerate(scripts)]
    spent = [CTxOut(c["sats"], spk) for c, (_, _, spk) in zip(coins, leaves)]
    fill(
        lambda i, key: keys.sign(
            key,
            TaprootSignatureHash(
                tx,
                spent,
                0,
                i,
                scriptpath=True,
                leaf_script=leaves[i][0],
                leaf_ver=LEAF_C2,
                codeseparator_pos=0xFFFFFFFF,
                key_version=KEY_VERSION[key[0]],
            ),
        )
    )
    made = [
        {"txid": tx.txid_hex, "vout": i, "sats": out.nValue, "lock": lock}
        for i, (out, lock) in enumerate(zip(tx.vout, locks))
    ]
    return {"txid": tx.txid_hex, "hex": tx.serialize().hex(), "from": coins, "to": made}


# --- The job -------------------------------------------------------------------------------------


def outpoint(coin):
    return f"{coin['txid']}:{coin['vout']}"


class Job:
    def __init__(self, folder, rpc_url, cookie_file, per_block, until):
        self.folder, self.path, self.until = folder, os.path.join(folder, "state.json"), until
        self.rpc_url, self.cookie_file, self.per_block = rpc_url, cookie_file, per_block
        try:
            with open(self.path) as f:
                self.state = json.load(f)
        except FileNotFoundError:
            self.state = {"seed": secrets.token_hex(32), "positions": 0, "coins": {}, "unsent": []}
            self.save()
        self.keys = Keys(bytes.fromhex(self.state["seed"]))
        self.next_claim = 0

    def save(self):
        with open(os.open(self.path + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump(self.state, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(self.path + ".new", self.path)
        # A power cut must not bring back the state from before a signature went out.
        folder = os.open(self.folder, os.O_RDONLY)
        os.fsync(folder)
        os.close(folder)

    def rpc(self, method, *params):
        with open(self.cookie_file, "rb") as f:
            auth = base64.b64encode(f.read().strip()).decode()
        body = json.dumps({"jsonrpc": "1.0", "id": 1, "method": method, "params": params}).encode()
        headers = {"Authorization": f"Basic {auth}", "Content-Type": "application/json"}
        try:
            with urllib.request.urlopen(urllib.request.Request(self.rpc_url, body, headers), timeout=60) as r:
                answer = json.load(r)
        except urllib.error.HTTPError as e:  # the node answers a refusal with a 500 and its reason
            answer = json.loads(e.read() or b'{"error": "no body"}')
        if answer.get("error"):
            raise RuntimeError(answer["error"])
        return answer["result"]

    def send(self, txs):
        """Send in order, parents first. The state only ever holds coins the node has taken.

        What is signed is saved first and sent again as it is until the node takes it, so that a
        SHRINCS position signs once whatever fails in between.
        """
        self.state["unsent"] += txs
        self.save()
        coins, left, refused, sent = self.state["coins"], {}, [], 0
        for tx in self.state["unsent"]:
            # Nothing after the end, and nothing before its parent.
            if time.time() >= self.until or any(c["txid"] in left for c in tx["from"]):
                left[tx["txid"]] = tx
                continue
            try:
                self.rpc("sendrawtransaction", tx["hex"])
            except RuntimeError as e:
                if "already" not in str(e):
                    refused.append(str(e))
                    if "missing" in str(e):  # spent, or gone in a reorg
                        for c in tx["from"]:
                            coins.pop(outpoint(c), None)
                    else:
                        left[tx["txid"]] = tx
                    continue
            for c in tx["from"]:
                coins.pop(outpoint(c), None)
            coins.update((outpoint(c), c) for c in tx["to"])
            sent += 1
        self.state["unsent"] = list(left.values())
        self.save()
        log("sent", sent, "kept", len(left), "refused", len(refused), *refused[:1], "coins", len(coins))

    def make(self, coins):
        """The next transaction from the front of `coins`, whose outputs join its back."""
        count = 1
        inputs = [coins.popleft()]
        if random.random() < 0.06:
            some = random.randrange(2, 7)
            if len(self.state["coins"]) < POOL:
                count = some
            else:
                inputs += [coins.popleft() for _ in range(min(some - 1, len(coins)))]
        # Merge coins that fees have worn down.
        while sum(c["sats"] for c in inputs) < 20_000 * count and coins:
            inputs.append(coins.popleft())
        if sum(c["sats"] for c in inputs) < 20_000 * count:
            return None
        tx = spend(self.state, self.keys, inputs, count)
        coins.extend(tx["to"])
        return tx

    def batch(self):
        """Sign and send one block's worth, from the coins that have waited longest."""
        signed = {outpoint(c) for tx in self.state["unsent"] for c in tx["from"]}
        free = deque(c for o, c in self.state["coins"].items() if o not in signed)
        txs = []
        # What is left from earlier rounds counts towards this one.
        while free and len(txs) + len(self.state["unsent"]) < self.per_block:
            tx = self.make(free)
            if not tx:
                break
            txs.append(tx)
        self.send(txs)

    def claim(self):
        """Ask the faucet for a coin, for its proof of work. Returns the coin once the node has it."""

        def ask(path, body=None):
            data = None if body is None else json.dumps(body).encode()
            headers = {"Content-Type": "application/json", "User-Agent": "shrincsnet-load"}
            with urllib.request.urlopen(urllib.request.Request(FAUCET + path, data, headers), timeout=30) as r:
                return json.load(r)

        lock = new_lock(self.state)
        self.save()
        script = leaf(self.keys, lock)[2]
        puzzle, nonce = ask("challenge"), 0
        while (
            int.from_bytes(hashlib.sha256(f"{puzzle['challenge']}:{nonce}".encode()).digest())
            >> 256 - puzzle["bits"]
        ):
            nonce += 1
        address = segwit_addr.encode_segwit_address("tb", script[0] - 0x50, script[2:])
        txid = ask(
            "claim",
            {"address": address, "sats": CLAIM_SATS, "challenge": puzzle["challenge"], "nonce": str(nonce)},
        )["txid"]
        for _ in range(60):
            for vout in range(2):
                out = self.rpc("gettxout", txid, vout, True)
                if out and out["scriptPubKey"]["hex"] == script.hex():
                    return {"txid": txid, "vout": vout, "sats": round(out["value"] * 1e8), "lock": lock}
            time.sleep(5)
        raise RuntimeError(f"the node never saw the faucet's {txid}")

    def top_up(self):
        coins = self.state["coins"]
        enough = len(coins) >= POOL // 2 and sum(c["sats"] for c in coins.values()) >= CLAIM_SATS // 4
        if enough or self.state["unsent"] or time.time() < self.next_claim:
            return
        self.next_claim = time.time() + CLAIM_EVERY
        coin = self.claim()
        coins[outpoint(coin)] = coin
        self.send([spend(self.state, self.keys, [coin], max(50, POOL - len(coins)))])

    def round(self):
        mempool = self.rpc("getmempoolinfo")
        if mempool["bytes"] >= ROOM:
            log("waiting for room:", mempool["size"], "transactions,", mempool["bytes"], "vB")
            return
        self.top_up()
        self.batch()

    def run(self, every):
        log("running until", datetime.fromtimestamp(self.until, UTC), "coins", len(self.state["coins"]))
        while time.time() < self.until:
            next_round = time.monotonic() + every
            try:
                self.round()
            # The node or the faucet failed: try again next round.
            except (RuntimeError, OSError, http.client.HTTPException, ValueError, KeyError) as e:
                log("round failed:", repr(e)[:300])
            time.sleep(max(0, next_round - time.monotonic()))
        log("done")


if __name__ == "__main__":
    env = os.environ
    until = datetime.fromisoformat(env["UNTIL"])
    if until.tzinfo is None:
        sys.exit("UNTIL needs a time zone, such as 2026-12-30T16:00Z")
    Job(
        env.get("STATE_DIR", "/state"),
        env["RPC_URL"],
        env["RPC_COOKIE_FILE"],
        int(env.get("PER_BLOCK", "50")),
        until.timestamp(),
    ).run(150)
