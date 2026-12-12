# Testnet5 faucet

This fork of [rbitcoin.space v0.6.0](https://github.com/smolcars/rbitcoin-space/tree/v0.6.0) adds an optional Testnet5 faucet. The explorer stays at `/testnet5/`. The short paths `/` and `/faucet` redirect to the explorer and `/testnet5/faucet`. Visitors supply a native SegWit or Taproot receive address from their own wallet. Testnet4, Testnet5 and Signet share address encodings. The signer checks the node's chain and genesis independently.

## Boundaries

| Component | Has access to | Cannot do through its normal interface |
| --- | --- | --- |
| `rbitcoin-space` | Explorer data, node reads, OAuth clients, private identity key, memory-only sessions and claim socket | Read the seed or journal, select inputs, change a payout amount or order a sweep |
| `faucet-signer` | Wallet, payment journal, node credentials, claims socket and a separate administration socket | Accept HTTP, OAuth tokens, arbitrary transaction bytes or a caller-selected amount |
| `faucet-signer rpc-reader` | Read-only mount of the RPC cookie and a fixed upstream endpoint | Access the journal or sockets, forward arbitrary methods, URLs or headers |
| StartOS actions | Operator settings, backup volumes and administration socket | Issue visitor claims or show a visitor's account history |

The signer trusts the web process to authenticate a provider account. A compromised web process could invent account codes and spend up to the signer's rolling limit. Protect the host, proxy and OAuth registrations. Fees have separate per-transaction limits. There is no aggregate daily fee allowance.

The StartOS service `rbitcoin-space-testnet-faucet` runs three subcontainers from one image. Only the explorer exposes a website. Run each binary as uid and gid 65532 in its own mount namespace. Never mount the signer settings, wallet or administration directory in the explorer. Mount the claims directory read-only in the explorer and writable in the signer. Unix socket access still works through a read-only mount. Both configuration files are private. Their exact fields are in [faucet-protocol](../crates/faucet-protocol/src/lib.rs). The wrapper generates them from operator settings.

- `FAUCET_CONFIG` selects the explorer's web JSON file. It requires only `TESTNET5_*` endpoints, `BROADCAST_ENABLED=false` and `LOG_REQUESTS=off`. Keep client logging, analytics, Onion-Location, MCP and base paths disabled. `SITE_NAME` controls the branding. The explorer alone runs without this JSON file.
- `FAUCET_SIGNER_CONFIG` selects the signer's JSON file. Set `rpc` and `esplora` to the node's private HTTP origins with ports and `cookie` to the mounted cookie file. The signer and the private reader each re-read the cookie on every request.
- StartOS launches `faucet-signer rpc-reader` separately. Set `NODE_RPC`, `NODE_COOKIE`, `READER_PORT` and a fresh 32-byte hex `READER_PASSWORD`. The reader listens on IPv4 loopback only. Give the explorer the loopback address, user `explorer` and reader password. Only the RPC calls used by [the node client](../crates/node/src/rpc.rs) are allowed. A single unsupported call rejects an entire batch. The reader has no wallet or signer configuration. Keep both the real RPC endpoint and its cookie out of the web configuration.
- `faucet-signer init /wallet` runs only on first installation with an empty private directory. Normal startup requires both the original wallet and matching journal. The directory lock excludes a second signer using the same volume. Never run two copies of a backup.
- The production signer accepts only Testnet5. It requires rbitcoin with RPC, Electrum for the explorer, Esplora and the script-hash index. The test target is rbitcoin 0.10.2. The public explorer is available with a disconnected signer or intentionally absent OAuth settings. Leave origin and proxy unset together for read-only mode. Invalid settings prevent startup.

## Sign-in and claims

Use a dedicated HTTPS host. For an installation at `https://testnet5.info`, retain the existing Testnet4 registrations and append these exact callbacks where the provider allows it. Check the available slots and verify both sites before opening payouts. Shared registrations also share provider limits and secret rotations.

| OAuth provider | Additional callback | Requested permissions |
| --- | --- | --- |
| GitHub | `https://testnet5.info/auth/callback/github` | Public identity, no extra scope |
| Discord | `https://testnet5.info/auth/callback/discord` | `identify` |
| X | `https://testnet5.info/auth/callback/x` | `users.read tweet.read` |

GitHub sign-in requests no scopes. A token response missing its scope or reporting any grant is refused before profile lookup. If a shared application returns a broader grant, review that authorization before making changes that might affect other sites.

Keep the `iss` query parameter intact on callbacks. The faucet checks it against [GitHub's OAuth issuer](https://github.com/.well-known/oauth-authorization-server/login/oauth) (`https://github.com/login/oauth`) or Discord's issuer (`https://discord.com`) before exchanging the code. A missing or mismatched issuer for either provider produces a provider error. X can omit the issuer.

Preserve the host, path, query and WebSocket upgrades through the tunnel. Configure one immediate proxy IP that replaces the forwarded scheme with `https` for secure requests. Do not trust a shared bridge or a client-supplied forwarding header. Check direct access with forged headers and leave sign-in disabled if the peer cannot be distinguished. Bypass caching and request logging on `/auth/*` and `/testnet5/app/faucet*`. Keep the Cloudflare analytics beacon off. Verify any visitor-IP header independently before using it for rate limits.

The private routes sit outside the explorer's cross-origin API. A status GET returns availability, payout, return address, spendable balance and account rules. A signed-in session also sees its own last 50 receipts. Browser POSTs require the configured HTTPS host and peer, exact origin and `X-Faucet-CSRF`. Login uses single-use state bound to the browser and provider, S256 PKCE and a five-minute deadline. The token exchange and profile lookup share a deadline. Up to 32 sign-ins per client and 1,024 total can be pending. Visitors behind a proxy share its limit unless client addresses come from a trusted source. Completion or cancellation frees the slot. A callback creates a session without initiating a payment. Session cookies are host-only, Secure and HttpOnly. Sessions expire after 30 minutes or disappear on restart. A policy change invalidates old sessions and quotes.

The browser checks an uncertain payment using a CSRF-protected POST to `/testnet5/app/faucet/receipt`. It keeps the original request ID and hashes of the session and destination in tab storage when available. It can retry only that request for the same destination after a missing receipt. A refresh never sends a payment. Receipts survive a temporary signer outage on screen while the session is valid. Local node acceptance does not prove propagation or confirmation.

After the account-age check, only an HMAC-SHA256 account code survives. Its input is `faucet-v1`, a zero byte, the provider name, another zero byte and the decimal account ID. The key is 32 random bytes unique to this installation. Back it up with the journal. Tokens, profile details and account dates are discarded. No visitor seed is needed. A payment's script and value become public on broadcast.

## Accounting and recovery

The initial payout is 1,000,000 sats net. The initial cap is 500 claims per rolling 24 hours. Age defaults to six calendar months. Zero months disables that check. Zero repeat days means one lifetime payment per provider account. The optional GitHub operator can repeat after submission. Previous unsettled payments must pass a fresh check before a repeat. All other checks still apply. Start paused. The wrapper initially limits fees to 10 sat/vB and 10,000 sats per transaction. An operator can adjust these values.

1. The wallet generates a random 32-byte seed and derives separate Taproot receiving and change keys. Only confirmed external deposits count. Coins below 1,000 sats are excluded. The signer scans both scripts for confirmed funds and flags unspent change absent from the journal. This warning can disappear once the output is spent. The normal scan rotates through up to 128 fresh and 128 journal candidates per pass. Recovery stops on an incomplete scan or more than 1,024 fresh candidates. An unavailable script index may leave independently verified journal change usable during ordinary operation. Check incomplete scans in StartOS before further funding or retirement.
2. Prefer confirmed funds and split useful change into a reserve of up to eight outputs during normal payments. The signer checks that change can pay the next visitor at current fees, reducing the split or trying alternative inputs as needed. With automatic preparation enabled, the signer also checks for a needed standalone split each minute. At most one standalone split can be outstanding, with at least an hour between splits. Maintenance consumes no claim slot.
3. Only recorded change still held by the local node can extend an unconfirmed chain. Branches share the default allowance of eight payouts. Recipient spends count toward the node's cluster limits. The signer checks the live fee floor, cluster headroom and `testmempoolaccept`. An unsafe new payment is refused before it consumes eligibility.
4. The single signer journals the unique request, account, selected inputs, change, receipt and exact signed bytes in one SQLite transaction before submitting. Retrying a request ID returns its original receipt only to its owner. A pending or unresolved claim holds a slot. Submitted claims use their first observed submission time. Maintenance fees and retirement transfers never use payout slots.
5. The signer checks missing payments parent-first and can resubmit only the saved bytes. It records progress before each bounded lookup. A timeout leaves the reservation intact while later checks move on to other payments. Pausing stops automatic spending and rebroadcast. The signer acknowledges pause on its private admin socket after writing the paused policy version to the wallet directory. That policy stays paused across restarts. Other funding remains independent. Review unconfirmed, pending and unresolved counts in StartOS. Never delete reservations to force another attempt.

Back up the stopped service's settings and wallet together. This includes provider secrets, the identity key, seed and full journal. Keep the backup private. Restore starts locked. Reconcile all saved payments, check the missing interval since backup and confirm that no other signer is running. A backup cannot reconstruct lost eligibility records from the chain. Completing recovery leaves spending paused. Re-enable explicitly after review.

To retire, pause and settle payments, then mark the faucet retired. Preview the destination, exact fee, net amount and excluded funds. Confirm the single-use preview within two minutes. Changes to the selected inputs or fee require a new preview. Each sweep uses at most 128 inputs, subject to the fee limits. Keep the wallet for later returns. No website route can authorize retirement.

## Local verification

Run the following from the fork root with Python assertions enabled. Remove `-O` and unset `PYTHONOPTIMIZE` before running the scripts. Docker Compose is required for the private chain. Each chain test creates a fresh randomly named project and removes its own node and data. The test build requires both the `regtest` feature and an explicit environment switch set by the harness. The image build selects neither.

```sh
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
RUST_TEST_THREADS=4 cargo test --locked --workspace
cargo build --locked -p faucet-signer --features regtest
python3 -B dev/regtest/faucet.py
python3 -B dev/regtest/faucet.py --maintenance
python3 -B dev/regtest/faucet.py --limit
python3 -B dev/regtest/faults.py
```

The first exercise removes the whole mempool and reconstructs just the mined chain. It checks transaction identities, child inputs, recipient activity, the eighth payout, an unrelated deposit, reorgs, cookie replacement, concurrent requests, paused recovery and stale sweep approval. The maintenance test waits for the real one-minute timer. The limit test submits 500 distinct payments, checks the refusal of claim 501 and restarts the signer. The fault test stops the process at preflight, before submission and after the node accepts a payment. The Rust HTTP tests use a loopback provider. The frontend faucet tests use browser fixtures.

After building and loading a local production image, run `python3 -B dev/regtest/faucet_image.py IMAGE_ID` to exercise the two containers, wallet initialization, read-only claims mount, redirects, pause state and signer outage. It also checks that the signer rejects `FAUCET_REGTEST=1` and leaves an empty wallet directory untouched. The separate StartOS wrapper describes how to build both S9PKs. Local checks do not establish live OAuth registrations, proxy trust, StartOS restore behavior or Testnet5 relay.
