import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { Sats } from "../../components/Amount";
import { Hash, HashFull } from "../../components/Hash";
import { QrButton } from "../../components/qr/QrButton";
import { SectionHeader } from "../../components/SectionHeader";
import { ErrorState, Loading } from "../../components/States";
import { TimeUtc } from "../../components/Time";
import { loadConfig, readConfig } from "../../lib/config";
import { formatBtc, formatSats } from "../../lib/format";
import { paths } from "../../lib/network";
import { usePageTitle } from "../../lib/page";
import NotFoundPage from "../not-found/NotFoundPage";
import {
  AVAILABILITY,
  availableFor,
  canClaim,
  fitsPayout,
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
import { checkPayment, payment, type Pending, readPending, savePending } from "./pending";
import { providerIcons } from "./providerIcons";
import "./Faucet.css";

const INVALID =
  "Check your receive address. Paste a native SegWit or Taproot address from your own Testnet5 wallet.";
const ORIGINAL = "Paste the same address you used for the original request.";
const CHECKING =
  "Checking payment. Check your wallet and refresh your receipts before requesting more coins.";

const PROBLEMS = {
  age: "We could not verify that this account is old enough. Try another account.",
  denied: "Sign-in was cancelled. Choose a provider to try again.",
  auth: "Sign-in failed. Try again or choose another provider.",
  provider: "We couldn't verify the provider's response. Try again or choose another provider.",
  expired: "Sign-in expired. Choose a provider to try again.",
  signed_out: "Your session expired. Sign in again to continue.",
  origin: "Open the public HTTPS address of this faucet to sign in.",
  invalid_address: INVALID,
  invalid: "The faucet rejected this request. Refresh before trying again.",
  stale: "The payout rules changed. Review the current amount before requesting it again.",
  ineligible: "This account cannot claim again yet. Check your receipts below.",
};

function problem(code: string): string | undefined {
  return Object.hasOwn(PROBLEMS, code) ? PROBLEMS[code as keyof typeof PROBLEMS] : undefined;
}

const ICONS = {
  positive: "M5 8l2 2 4-4",
  negative: "M8 4.5v4M8 11v.5",
  caution: "M8 4.5V8l2 1.5",
};
const TONES: Record<Receipt["state"], keyof typeof ICONS> = {
  unresolved: "negative",
  confirmed: "positive",
  pending: "caution",
  submitted: "caution",
};

function State(props: { label: string; tone: keyof typeof ICONS }) {
  return (
    <span class="faucet__state" data-tone={props.tone}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" />
        <path d={ICONS[props.tone]} />
      </svg>
      {props.label}
    </span>
  );
}

function Receipts(props: { items: Receipt[]; unavailable: boolean }) {
  return (
    <section class="faucet__history" aria-labelledby="receipts">
      <SectionHeader title="Your receipts" id="receipts" />
      <Show when={props.items.some((r) => r.state === "submitted")}>
        <p>
          Acceptance by the faucet’s node does not guarantee other nodes have seen the transaction.
        </p>
      </Show>
      <Show when={props.unavailable && props.items.length > 0}>
        <p>These are the last known receipts. Refresh to check their current status.</p>
      </Show>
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
                  <State label={STAGES[r.state]} tone={TONES[r.state]} />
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
                  <p>Check your wallet and refresh later. This payment is still unresolved.</p>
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

function refusal(code: string): string | undefined {
  if (code === "unavailable") return undefined;
  if (Object.hasOwn(AVAILABILITY, code)) return AVAILABILITY[code as keyof typeof AVAILABILITY][1];
  return problem(code);
}

export default function FaucetPage() {
  usePageTitle(() => "Faucet");
  const [enabled, setEnabled] = createSignal<boolean | undefined>(undefined);
  const [data, setData] = createSignal<Faucet | undefined>(undefined);
  const [notice, setNotice] = createSignal<string>();
  const [address, setAddress] = createSignal("");
  const [busy, setBusy] = createSignal<Action | undefined>("refresh");
  const [announcement, setAnnouncement] = createSignal("");
  const [checking, setChecking] = createSignal(false);
  const [retry, setRetry] = createSignal(false);
  const [hidden, setHidden] = createSignal(false);
  const [stored, setStored] = createSignal(true);
  const [redirecting, setRedirecting] = createSignal(false);
  let outstanding = readPending();
  let active: AbortController | undefined;
  let channel: BroadcastChannel | undefined;
  let left = false;
  let expires: ReturnType<typeof setTimeout> | undefined;
  let acknowledged: Receipt | undefined;

  function remember(item?: Pending) {
    outstanding = item;
    setStored(savePending(item));
    setChecking(!!item);
    setRetry(false);
  }

  function record(receipt: Receipt) {
    remember();
    acknowledged = receipt;
    setAddress("");
    setAnnouncement(`Payment recorded. ${STAGES[receipt.state]}. See your receipts.`);
  }

  function clearPrivate() {
    clearTimeout(expires);
    remember();
    acknowledged = undefined;
    setAnnouncement("");
    setData(undefined);
    setAddress("");
  }

  function expire() {
    active?.abort();
    active = undefined;
    clearPrivate();
    setNotice(PROBLEMS.signed_out);
    setBusy(undefined);
    setHidden(false);
  }

  async function send(signal: AbortSignal, f: Faucet, csrf: string) {
    if (!canClaim(f) || (outstanding && !retry())) return false;
    const destination = receiveAddress(address());
    if (!destination || destination === f.status.return_address) {
      setNotice(INVALID);
      return false;
    }
    if (!fitsPayout(destination, f.status.payable_lengths)) {
      setNotice(availableFor(f.status.payable_lengths));
      return false;
    }
    const original = outstanding;
    const item = await payment(csrf, destination, original);
    if (signal.aborted) return false;
    if (!item) {
      setNotice(ORIGINAL);
      return false;
    }
    // A navigation or a lost response must not turn a retry into a second payment.
    remember(item);
    setAnnouncement("");
    try {
      const reply = await request(signal, {
        path: "claim",
        csrf,
        body: { id: item.id, address: destination, version: f.version },
      });
      if (signal.aborted) return true;
      if (
        typeof reply !== "object" ||
        !reply ||
        !("receipt" in reply) ||
        !isReceipt(reply.receipt) ||
        reply.receipt.id !== item.id ||
        reply.receipt.amount !== f.status.payout
      )
        throw new Error("Missing receipt");
      record(reply.receipt);
    } catch (error) {
      if (outstanding !== item) return false;
      const message = error instanceof RefusalError ? refusal(error.message) : undefined;
      if (message) {
        if (error instanceof RefusalError && error.message === "signed_out") {
          expire();
          return false;
        }
        remember();
        setNotice(message);
      } else {
        setAddress("");
      }
    }
    return true;
  }

  async function act(signal: AbortSignal, action: Exclude<Action, "refresh">, f: Faucet) {
    if (!f.secure || !f.csrf) return false;
    const csrf = f.csrf;
    if (action === "claim") return send(signal, f, csrf);
    if (action === "logout") {
      await request(signal, { path: "logout", csrf, body: {} });
      if (!signal.aborted) {
        clearPrivate();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is origin-scoped.
        channel?.postMessage("logout");
      }
      return true;
    }
    const reply = await request(signal, { path: "login", csrf, body: { provider: action } });
    if (signal.aborted) return false;
    const url = signInUrl(reply, action);
    if (!url) throw new Error("Unexpected provider");
    window.location.assign(url);
    // Keep all provider buttons locked while the next document loads.
    setRedirecting(true);
    return false;
  }

  function preserveReceipts(next: Faucet, previous?: Faucet) {
    if (previous && next.status.state === "unavailable" && next.status.receipts.length === 0) {
      next.status.receipts = previous.status.receipts;
    }
    // A window can regain focus in the middle of a keyboard walk. Preserve the controls
    // of unchanged receipts across the focus check, including the reader's place in the list.
    if (
      previous &&
      JSON.stringify(next.status.receipts) === JSON.stringify(previous.status.receipts)
    )
      next.status.receipts = previous.status.receipts;
    if (!acknowledged) return;
    const id = acknowledged.id;
    if (next.status.receipts.some((r) => r.id === id)) {
      if (next.status.state !== "unavailable") acknowledged = undefined;
    } else next.status.receipts = [acknowledged, ...next.status.receipts];
  }

  async function refresh(controller: AbortController, current?: Faucet) {
    const start = Date.now();
    const next = await request(controller.signal);
    if (active !== controller) return;
    if (!isFaucet(next)) throw new Error("Missing status");
    const same = next.provider === current?.provider && next.csrf === current?.csrf;
    if (!same && (current || acknowledged)) clearPrivate();
    clearTimeout(expires);
    if (next.session_remaining !== null) {
      const remaining = next.session_remaining * 1000 - (Date.now() - start);
      if (remaining <= 0) {
        expire();
        return;
      }
      expires = setTimeout(expire, remaining);
    }
    if (outstanding) {
      const result = await checkPayment(controller.signal, next, outstanding);
      if (active !== controller) return;
      if (result === "other_session") remember();
      else if (typeof result === "object") record(result);
      else {
        setChecking(true);
        setRetry(result === "missing");
      }
    }
    preserveReceipts(next, same ? current : undefined);
    setData(next);
    setHidden(false);
  }

  // Explicit actions and reads are serialized. Expiry and logout invalidate in-flight replies.
  async function run(action: Action = "refresh", initial = false) {
    if (left || active || redirecting()) return;
    const current = data();
    let controller = new AbortController();
    active = controller;
    setBusy(action);
    if (!initial) setNotice(undefined);
    let timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      if (enabled() === undefined) {
        const config = await (initial ? loadConfig() : readConfig());
        if (!config || active !== controller) return;
        setEnabled(config.faucet ?? false);
        if (!config.faucet) return;
      }
      if (action !== "refresh") {
        try {
          if (!current || !(await act(controller.signal, action, current))) return;
        } catch (error) {
          if (active !== controller) return;
          const code = error instanceof RefusalError ? error.message : "";
          if (action === "claim") {
            setNotice("Could not prepare your request. Refresh this page and try again.");
            return;
          }
          const fallback =
            action === "logout" ? "Could not sign out. Refresh and try again." : PROBLEMS.auth;
          if (code === "signed_out") {
            expire();
            return;
          }
          setNotice(problem(code) ?? fallback);
        }
      }
      if (active !== controller) return;
      clearTimeout(timeout);
      controller = new AbortController();
      active = controller;
      timeout = setTimeout(() => controller.abort(), 20_000);
      setBusy("refresh");
      await refresh(controller, current);
    } catch (error) {
      if (active !== controller) return;
      if (error instanceof RefusalError && error.message === "signed_out") {
        expire();
        return;
      }
      setRetry(false);
      if (
        current &&
        action !== "logout" &&
        (acknowledged || current.status.receipts.length > 0 || outstanding)
      ) {
        const offline: Faucet = {
          ...current,
          status: {
            ...current.status,
            state: "unavailable",
            eligible: false,
            balance: null,
            return_address: null,
          },
        };
        preserveReceipts(offline, current);
        setData(offline);
      } else {
        setData(undefined);
        setAddress("");
        acknowledged = undefined;
        setAnnouncement("");
      }
    } finally {
      clearTimeout(timeout);
      if (active === controller) {
        active = undefined;
        if (!redirecting()) setBusy(undefined);
      }
    }
  }

  onSettled(() => {
    const error = new URLSearchParams(location.search).get("error");
    if (error !== null) {
      setNotice(problem(error));
      history.replaceState(history.state, "", location.pathname);
    }
    void run("refresh", true);
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    const revalidate = () => {
      if (!data()?.provider || document.hidden || active) return;
      setHidden(true);
      void run();
    };
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel("faucet-session");
      channel.addEventListener("message", (event) => {
        if (event.data === "logout" && (data()?.provider || active)) expire();
      });
    }
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      left = true;
      active?.abort();
      active = undefined;
      clearTimeout(expires);
      channel?.close();
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  });

  return (
    <Show when={enabled() !== false} fallback={<NotFoundPage />}>
      <div class="wrap faucet">
        <p class="visually-hidden" role="status">
          {hidden() ? "" : announcement()}
        </p>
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
                title={notice() === PROBLEMS.signed_out ? "Session ended" : "Faucet unavailable"}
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
            const requestLabel = () => {
              if (busy() === "claim") return "Requesting…";
              const verb = retry() ? "Retry" : "Request";
              return `${verb} ${formatSats(status().payout)} sats`;
            };
            const sizeError = () => {
              const dest = receiveAddress(address());
              if (dest && !fitsPayout(dest, status().payable_lengths))
                return availableFor(status().payable_lengths);
              return undefined;
            };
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
                    <p>
                      {AVAILABILITY[state()][1]}
                      <Show when={state() === "ready" && availableFor(status().payable_lengths)}>
                        {(limits) => <> {limits()}</>}
                      </Show>
                    </p>
                  </div>
                </div>
                <Show when={hidden() && !busy()}>
                  <ErrorState
                    title="Could not check your session"
                    message="Refresh to check your receipts."
                    retry={() => void run()}
                  />
                </Show>
                <div class="faucet__columns" hidden={hidden()}>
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
                              <Show when={checking() && busy() !== "claim"}>
                                <p role="status" class="faucet__notice">
                                  {CHECKING}
                                  <Show when={!stored()}>
                                    {" "}
                                    Keep this tab open. Browser storage is unavailable.
                                  </Show>
                                  <Show when={retry() && canClaim(f())}>
                                    {" "}
                                    No receipt yet. You can retry the same request using the
                                    original address.
                                  </Show>
                                </p>
                              </Show>
                              <Show
                                when={
                                  canClaim(f()) && (!checking() || retry() || busy() === "claim")
                                }
                                fallback={
                                  <Show
                                    when={!checking() && state() === "ready" && !status().eligible}
                                  >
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
                                  aria-invalid={
                                    sizeError() || notice() === INVALID || notice() === ORIGINAL
                                      ? "true"
                                      : "false"
                                  }
                                  value={address()}
                                  disabled={!!busy()}
                                  onInput={(e) => {
                                    setNotice(undefined);
                                    setAddress(e.currentTarget.value);
                                  }}
                                />
                                <button
                                  type="button"
                                  class="btn btn--accent"
                                  disabled={
                                    !!busy() ||
                                    !!sizeError() ||
                                    !address().trim() ||
                                    (checking() && !retry())
                                  }
                                  onClick={() => void run("claim")}
                                >
                                  {requestLabel()}
                                </button>
                              </Show>
                            </>
                          )}
                        </Match>
                        <Match when={f().providers.length > 0}>
                          <Show when={redirecting()}>
                            <p role="status">
                              Opening sign-in… If you cancelled,{" "}
                              <button
                                class="btn"
                                type="button"
                                onClick={() => window.location.reload()}
                              >
                                reload the faucet
                              </button>{" "}
                              to try again.
                            </p>
                          </Show>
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
                      <Show when={notice() ?? (canClaim(f()) && sizeError())}>
                        {(warning) => (
                          <p role="alert" class="faucet__notice">
                            {warning()}
                          </p>
                        )}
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
