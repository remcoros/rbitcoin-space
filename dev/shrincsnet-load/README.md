# Shrincsnet load

Keeps [Shrincsnet](https://shrincsnet.com) busy with [Hashstone](https://hashstone.org) spends, so the explorer has blocks and a mempool worth looking at. Every 150 seconds, one block's time, it sends 50 transactions to a node: about 29,000 a day, 3% of each block and some 50 MB of chain a day, for everyone who runs a node.

**What it sends:** P2MR outputs, and one in five Taproot, all spent through leaf version `0xc2`: SHRINCS one-time signatures (just under half), P-521 (a quarter), 2-of-2, 2-of-3 and 3-of-3 across SHRINCS, P-521 and secp256k1 (a quarter), and a few SHRINCS stateless signatures of 5,777 bytes and plain secp256k1 keys. One in twenty also needs a hash's preimage. Of the three key types only SHRINCS is post-quantum.

**How it behaves:**

- It pays itself: every output is a new coin of its own. When it runs low it claims 1 test BTC from the faucet, which pays about ten days of fees.
- Fees are 0.2 to 1 sat/vB, never more, so anyone who pays more is mined first. It pauses while half a block or more is waiting.
- A stateful SHRINCS position is never given out twice, so its state must never be restored from a backup. Delete the volume instead: it starts again with new keys and a new claim.

## Run it

It calls `sendrawtransaction`, so point it only at a Shrincsnet node that is yours, never at a shared one ([`AGENTS.md`](../../AGENTS.md)).

```
docker build -t shrincsnet-load dev/shrincsnet-load
docker run -d --init --name shrincsnet-load --restart on-failure \
  -v shrincsnet-load:/state -v /path/to/rpc.cookie:/run/rpc.cookie:ro \
  -e RPC_URL=http://node:8332/ -e RPC_COOKIE_FILE=/run/rpc.cookie \
  -e UNTIL=2026-12-30T16:00Z shrincsnet-load
```

| Setting | Meaning |
|---|---|
| `RPC_URL` | The node's RPC |
| `RPC_COOKIE_FILE` | A file with its `user:password`, readable by the container's user (10001) |
| `UNTIL` | When to stop, with a time zone. Required, so it is never left running by accident |
| `PER_BLOCK` | Transactions every 150 seconds. Default 50 |

`docker rm -f shrincsnet-load` stops it early. The coins and the seed of their keys are in `/state/state.json`, mode 0600.
