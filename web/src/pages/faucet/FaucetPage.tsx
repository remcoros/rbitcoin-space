import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { Sats } from "../../components/Amount";
import { Hash, HashFull } from "../../components/Hash";
import { QrButton } from "../../components/qr/QrButton";
import { SectionHeader } from "../../components/SectionHeader";
import { ErrorState, Loading } from "../../components/States";
import { TimeUtc } from "../../components/Time";
import { loadConfig } from "../../lib/config";
import { formatBtc, formatSats } from "../../lib/format";
import { paths } from "../../lib/network";
import { usePageTitle } from "../../lib/page";
import NotFoundPage from "../not-found/NotFoundPage";
import {
  AVAILABILITY,
  canClaim,
  claimId,
  type Faucet,
  isFaucet,
  isReceipt,
  type Provider,
  PROVIDERS,
  type Receipt,
  receiveAddress,
  RefusalError,
  request,
  rules,
  signInUrl,
  STAGES,
} from "./faucet";
import { providerIcons } from "./providerIcons";
import "./Faucet.css";

const INVALID =
  "Check your receive address. Paste a native SegWit or Taproot address from your own Testnet5 wallet.";
const UNCERTAIN =
  "We could not verify the payment. Check your wallet and refresh your receipts before making another request.";

const PROBLEMS = {
  age: "We could not verify that this account is old enough. Try another account.",
  denied: "Sign-in was cancelled. Choose a provider to try again.",
  auth: "Sign-in failed. Try again or choose another provider.",
  provider: "We couldn't verify the provider's response. Try again or choose another provider.",
  expired: "Sign-in expired. Choose a provider to try again.",
  signed_out: "Your session expired. Sign in again to continue.",
  origin: "Open the public HTTPS address of this faucet to sign in.",
  invalid_address: INVALID,
  stale: "The payout rules changed. Review the current amount before requesting it again.",
  ineligible: "This account cannot claim again yet. Check your receipts below.",
};

function problem(code: string): string | undefined {
  return Object.hasOwn(PROBLEMS, code) ? PROBLEMS[code as keyof typeof PROBLEMS] : undefined;
}

function State(props: { label: string; tone: "positive" | "caution" | "negative" }) {
  return (
    <span class="faucet__state" data-tone={props.tone}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" />
        <path
          d={
            props.tone === "positive"
              ? "M5 8l2 2 4-4"
              : props.tone === "negative"
                ? "M8 4.5v4M8 11v.5"
                : "M8 4.5V8l2 1.5"
          }
        />
      </svg>
      {props.label}
    </span>
  );
}

function Receipts(props: { items: Receipt[]; unavailable: boolean }) {
  return (
    <section class="faucet__history" aria-labelledby="receipts">
      <SectionHeader title="Your receipts" id="receipts" />
      <Show
        when={props.items.length > 0}
        fallback={
          <p class="muted">
            {props.unavailable
              ? "Could not check your receipts. Refresh before requesting another payment."
              : "No payments for this account yet."}
          </p>
        }
      >
        <ul>
          <For each={props.items}>
            {(r) => (
              <li>
                <div class="faucet__line">
                  <State
                    label={STAGES[r.state]}
                    tone={
                      r.state === "unresolved"
                        ? "negative"
                        : r.state === "confirmed"
                          ? "positive"
                          : "caution"
                    }
                  />
                  <strong>
                    <Sats sats={r.amount} />
                  </strong>
                </div>
                <div class="faucet__line">
                  <TimeUtc time={r.created} />
                  <Show when={r.state === "submitted" || r.state === "confirmed"}>
                    <Hash value={r.txid} href={paths.tx(r.txid)} copyLabel="Copy transaction ID" />
                  </Show>
                </div>
                <Show when={r.state === "unresolved"}>
                  <p>
                    Check your wallet. The operator needs to review this payment before you can
                    claim again.
                  </p>
                </Show>
                <Show when={r.state === "pending"}>
                  <p>Refresh to check for the transaction. You do not need to request it again.</p>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

type Action = "claim" | "logout" | "refresh" | Provider;

function failure(action: Action, code: string) {
  if (action === "logout") return "Could not sign out. Refresh and try again.";
  if (action !== "claim") return PROBLEMS.auth;
  if (code === "unavailable" || !Object.hasOwn(AVAILABILITY, code)) return UNCERTAIN;
  return AVAILABILITY[code as keyof typeof AVAILABILITY][1];
}

export default function FaucetPage() {
  usePageTitle(() => "Faucet");
  const [enabled, setEnabled] = createSignal<boolean | undefined>(undefined);
  const [data, setData] = createSignal<Faucet | undefined>(undefined);
  const [notice, setNotice] = createSignal<string>();
  const [address, setAddress] = createSignal("");
  const [busy, setBusy] = createSignal<Action | undefined>("refresh");
  let active: AbortController | undefined;
  let uncertain: string | undefined;
  let left = false;

  // Serialize explicit actions with reads so an older session cannot replace a newer one.
  async function run(action: Action = "refresh") {
    if (left || active) return;
    const controller = new AbortController();
    active = controller;
    const timeout = setTimeout(() => controller.abort(), 30_000);
    setBusy(action);
    const current = data();
    if (action !== "refresh") uncertain = undefined;
    if (current && !uncertain) setNotice(undefined);
    let receipt: Receipt | undefined;
    let id: string | undefined;
    try {
      if (action !== "refresh") {
        if (!current?.secure || !current.csrf) return;
        const { csrf, version } = current;
        if (action === "claim") {
          if (!canClaim(current)) return;
          const destination = receiveAddress(address());
          if (!destination || destination === current.status.return_address) {
            setNotice(INVALID);
            return;
          }
          id = claimId();
          const reply = await request(controller.signal, {
            path: "claim",
            csrf,
            body: { id, address: destination, version },
          });
          if (
            typeof reply !== "object" ||
            !reply ||
            !("receipt" in reply) ||
            !isReceipt(reply.receipt) ||
            reply.receipt.id !== id ||
            reply.receipt.amount !== current.status.payout
          )
            throw new Error("Missing receipt");
          receipt = reply.receipt;
          setAddress("");
        } else if (action === "logout") {
          await request(controller.signal, { path: "logout", csrf, body: {} });
          setAddress("");
          setData(undefined);
        } else {
          const url = signInUrl(
            await request(controller.signal, {
              path: "login",
              csrf,
              body: { provider: action },
            }),
            action,
          );
          if (!url) throw new Error("Unexpected provider");
          if (!left) window.location.assign(url);
          return;
        }
      }
    } catch (error) {
      const code = error instanceof RefusalError ? error.message : "";
      const message = problem(code) ?? failure(action, code);
      setNotice(message);
      if (message === UNCERTAIN) {
        uncertain = id;
        setAddress("");
      }
    } finally {
      clearTimeout(timeout);
      active = undefined;
      setBusy(undefined);
    }
    if (left) return;
    active = new AbortController();
    const readTimeout = setTimeout(() => active?.abort(), 20_000);
    setBusy("refresh");
    try {
      const next = await request(active.signal);
      if (!isFaucet(next)) throw new Error("Missing status");
      const sameSession = next.provider === current?.provider && next.csrf === current?.csrf;
      if (!sameSession) setAddress("");
      if (
        uncertain &&
        (next.status.receipts.some((r) => r.id === uncertain) || (current && !sameSession))
      ) {
        uncertain = undefined;
        setNotice(undefined);
      }
      // A committed payment may have outlived the signer. Never carry it to another session.
      if (
        receipt &&
        sameSession &&
        next.status.state === "unavailable" &&
        next.status.receipts.length === 0
      ) {
        next.status.receipts = [receipt];
      }
      setData(next);
    } catch {
      // Keep a receipt returned by the POST if the following status check failed.
      if (current && receipt) {
        setData({
          ...current,
          status: {
            ...current.status,
            state: "unavailable",
            eligible: false,
            balance: null,
            return_address: null,
            receipts: [receipt, ...current.status.receipts],
          },
        });
      } else {
        setData(undefined);
        setAddress("");
      }
    } finally {
      clearTimeout(readTimeout);
      active = undefined;
      setBusy(undefined);
    }
  }

  onSettled(() => {
    const error = new URLSearchParams(location.search).get("error");
    if (error !== null) {
      setNotice(problem(error));
      history.replaceState(history.state, "", location.pathname);
    }
    void loadConfig().then((c) => {
      if (left) return;
      setEnabled(c?.faucet ?? false);
      if (c?.faucet) void run();
    });
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", restore);
    return () => {
      left = true;
      active?.abort();
      window.removeEventListener("pageshow", restore);
    };
  });

  return (
    <Show when={enabled() !== false} fallback={<NotFoundPage />}>
      <div class="wrap faucet">
        <div class="faucet__line">
          <h1>Testnet5 faucet</h1>
          <button type="button" class="btn" disabled={!!busy()} onClick={() => void run()}>
            {busy() === "refresh" ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        <Show
          when={data()}
          fallback={
            <Show when={!busy()} fallback={<Loading label="Checking the faucet" />}>
              <ErrorState
                title="Faucet unavailable"
                message={
                  notice() ??
                  "We could not check the balance or your receipts. Try again later. You can still browse the explorer."
                }
                retry={() => void run()}
              />
            </Show>
          }
        >
          {(f) => {
            const status = () => f().status;
            const state = () => status().state;
            return (
              <>
                <div class="panel faucet__overview">
                  <dl>
                    <div>
                      <dt>You receive</dt>
                      <dd>
                        <Sats sats={status().payout} />
                      </dd>
                      <dd class="muted num">{formatBtc(status().payout)} tBTC</dd>
                    </div>
                    <div>
                      <dt>Spendable balance</dt>
                      <dd>
                        {status().balance === null ? (
                          "Unknown"
                        ) : (
                          <Sats sats={status().balance ?? 0} />
                        )}
                      </dd>
                      <dd class="muted num">
                        {status().balance === null
                          ? "Could not check the node"
                          : `${formatBtc(status().balance ?? 0)} tBTC`}
                      </dd>
                    </div>
                  </dl>
                  <div class="faucet__availability" role="status">
                    <State
                      label={AVAILABILITY[state()][0]}
                      tone={state() === "ready" ? "positive" : "caution"}
                    />
                    <p>{AVAILABILITY[state()][1]}</p>
                  </div>
                </div>
                <div class="faucet__columns">
                  <div class="faucet__stack">
                    <section aria-labelledby="claim" class="faucet__claim">
                      <SectionHeader id="claim" title="Request test coins">
                        <Show when={f().provider}>
                          <button
                            type="button"
                            class="btn"
                            disabled={!!busy()}
                            onClick={() => void run("logout")}
                          >
                            Sign out
                          </button>
                        </Show>
                      </SectionHeader>
                      <p>{rules(status().repeat_days, f().min_age_months)}</p>
                      <Switch>
                        <Match when={!f().secure || !f().csrf}>
                          <p>{PROBLEMS.origin}</p>
                        </Match>
                        <Match when={f().provider}>
                          {(who) => (
                            <>
                              <p class="muted">Signed in with {PROVIDERS[who()]}.</p>
                              <Show
                                when={canClaim(f())}
                                fallback={
                                  <Show when={state() === "ready" && !status().eligible}>
                                    <p>
                                      This account has already claimed. Check your receipts below.
                                    </p>
                                  </Show>
                                }
                              >
                                <Show when={status().receipts.length > 0}>
                                  <p>
                                    Check your receipts below before requesting another payment.
                                  </p>
                                </Show>
                                <label for="receive-address">Testnet5 receive address</label>
                                <input
                                  id="receive-address"
                                  class="mono"
                                  type="text"
                                  autocomplete="off"
                                  autocapitalize="off"
                                  placeholder="tb1q… or tb1p…"
                                  spellcheck="false"
                                  maxlength={90}
                                  aria-describedby="wallet-help"
                                  aria-invalid={notice() === INVALID ? "true" : "false"}
                                  value={address()}
                                  disabled={!!busy()}
                                  onInput={(e) => {
                                    if (notice() === INVALID) setNotice(undefined);
                                    setAddress(e.currentTarget.value);
                                  }}
                                />
                                <button
                                  type="button"
                                  class="btn btn--accent"
                                  disabled={!!busy() || !address().trim()}
                                  onClick={() => void run("claim")}
                                >
                                  {busy() === "claim"
                                    ? "Requesting…"
                                    : `Request ${formatSats(status().payout)} sats`}
                                </button>
                              </Show>
                            </>
                          )}
                        </Match>
                        <Match when={f().providers.length > 0}>
                          <div class="faucet__providers">
                            <For each={f().providers}>
                              {(p) => (
                                <button
                                  type="button"
                                  class="btn"
                                  disabled={!!busy()}
                                  onClick={() => void run(p)}
                                >
                                  <svg
                                    width="16"
                                    height="16"
                                    viewBox="0 0 16 16"
                                    fill="currentColor"
                                    aria-hidden="true"
                                  >
                                    <path d={providerIcons[p]} />
                                  </svg>
                                  Sign in with {PROVIDERS[p]}
                                </button>
                              )}
                            </For>
                          </div>
                        </Match>
                        <Match when={true}>
                          <p>Sign-in is unavailable. Try again later.</p>
                        </Match>
                      </Switch>
                      <Show when={notice()}>
                        <p role="alert" class="faucet__notice">
                          {notice()}
                        </p>
                      </Show>
                      <p class="muted" id="wallet-help">
                        Select <strong>Testnet5</strong> in your wallet, then choose Receive and
                        copy a native SegWit or Taproot address. Testnet4 and Signet also use{" "}
                        <span class="mono">tb1</span>. Never share your seed phrase.
                      </p>
                    </section>
                    <Show when={f().provider}>
                      <Receipts items={status().receipts} unavailable={state() === "unavailable"} />
                    </Show>
                  </div>
                  <div class="faucet__stack">
                    <Show when={state() !== "retired" && status().return_address}>
                      {(addressToFund) => (
                        <section aria-labelledby="returns" class="faucet__returns">
                          <SectionHeader id="returns" title="Return test coins" />
                          <p>
                            Finished testing? Send spare Testnet5 coins back to this public address
                            for the next person.
                          </p>
                          <HashFull value={addressToFund()} copyLabel="Copy return address">
                            <QrButton value={addressToFund()} what="return address" />
                          </HashFull>
                        </section>
                      )}
                    </Show>
                    <section aria-labelledby="privacy">
                      <SectionHeader id="privacy" title="What we keep" />
                      <p>
                        We save a private account code and payment records. We discard profile
                        details and sign-in tokens. Transactions are public.
                      </p>
                      <p>Sign in with the same account to see your recent receipts.</p>
                    </section>
                  </div>
                </div>
              </>
            );
          }}
        </Show>
      </div>
    </Show>
  );
}
