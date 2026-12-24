// The decoder (docs/API.md "Decoding"): one page for every network. The pasted string lives in
// the fragment, which no server sees, and goes to the server in a POST body. Everything decoded is
// the string's claim: drawn as text, and a URL is never a link. A raw transaction is checked on the
// server's first network (`POST /app/tx/check`) and drawn as the broadcast page draws it.
import { useLocation, useNavigate } from "@solidjs/router";
import {
  createEffect,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import type { JSX } from "@solidjs/web";
import { Amount } from "../../components/Amount";
import { CopyButton } from "../../components/CopyButton";
import { Hash } from "../../components/Hash";
import { More } from "../../components/More";
import { Empty, ErrorState, Loading } from "../../components/States";
import { ApiError, createRequest, postApp } from "../../lib/api";
import { useNow } from "../../lib/clock";
import { TimeUtc } from "../../components/Time";
import { formatRelative, groupDigits, truncateMiddle } from "../../lib/format";
import { loadConfig, readConfig } from "../../lib/config";
import { NETWORK_NAMES, type Network, onNetwork, paths } from "../../lib/network";
import { NetworkScope, usePageTitle } from "../../lib/page";
import { Link } from "../../components/Link";
import { CheckedTx } from "../push/CheckedTx";
import { type Checked, readChecked, readPasted } from "../push/push";
import {
  type Bark,
  type ChannelRef,
  type Decoded,
  type Feature,
  failure,
  type Invoice,
  isDecoded,
  type KeyRef,
  kindName,
  type Lnurl,
  networkName,
  type Offer,
  type PathRef,
  readFragment,
  type Refund,
  sats,
  splitHost,
} from "./decode";
import type { PsbtParseResult } from "./psbt";
import type { PsbtResult as PsbtResultComponent } from "./PsbtResult";
import { mentionsPsbt } from "./psbt-detect";
import { type Answer, ask, AskError, plan, read, TAG_NAMES } from "./service";
import "./Decode.css";

/** Largest raw PSBT accepted (1 MB); text encodings up to 2 MB are checked before decoding. */
const MAX_PSBT_FILE_BYTES = 2_000_016;

interface LoadedPsbt {
  name: string;
  result: PsbtParseResult;
  View?: typeof PsbtResultComponent;
}

/** The longest pasted PSBT text carried in history state; longer text is decoded in place. */
const MAX_STATE_PSBT = 256_000;

/** Long pastes by their history token, in this tab's memory only, so Back and Forward find them
 * again; the last few, never in history state or the URL. */
const longPastes = new Map<number, string>();
const KEPT_LONG_PASTES = 4;

/** Module-level counter so opaque file-upload history tokens never collide across remounts. */
let nextFileToken = 0;

export default function DecodePage() {
  usePageTitle(() => "Decode");
  const location = useLocation<{ psbt?: unknown; psbtFile?: unknown }>();
  const navigate = useNavigate();
  const pasted = () => readFragment(location.hash).trim();
  const statePsbt = () =>
    typeof location.state?.psbt === "string" ? location.state.psbt.trim() : "";
  const stateFile = () =>
    typeof location.state?.psbtFile === "number" ? location.state.psbtFile : 0;
  const [text, setText] = createSignal("");
  const [localPsbt, setLocalPsbt] = createSignal<LoadedPsbt | null>(null);
  const [psbtLoading, setPsbtLoading] = createSignal(false);
  const [dragging, setDragging] = createSignal(false);
  let formEl: HTMLFormElement | undefined;
  let psbtReqGen = 0;
  let activeFileToken = 0;

  onCleanup(() => {
    psbtReqGen++;
  });

  const decodePsbtTextLocally = async (raw: string) => {
    const mine = ++psbtReqGen;
    setPsbtLoading(true);
    setLocalPsbt(null);
    try {
      const mod = await import("./psbt");
      if (mine !== psbtReqGen) return;
      const result = mod.parsePsbtText(raw);
      if (result.ok) {
        const viewMod = await import("./PsbtResult");
        if (mine !== psbtReqGen) return;
        setLocalPsbt({ name: "", result, View: viewMod.PsbtResult });
      } else {
        setLocalPsbt({ name: "", result });
      }
    } catch {
      if (mine !== psbtReqGen) return;
      setLocalPsbt({
        name: "",
        result: { ok: false, code: "malformed", message: "Could not load the local PSBT decoder." },
      });
    } finally {
      if (mine === psbtReqGen) setPsbtLoading(false);
    }
  };

  // Synchronise textarea and local PSBT view with every route entry (history state, fragment, or
  // Back navigation to an empty `/decode` entry).
  createEffect(
    () => ({ h: pasted(), s: statePsbt(), f: stateFile() }),
    ({ h, s, f }) => {
      if (s !== "") {
        activeFileToken = 0;
        setText(s);
        void decodePsbtTextLocally(s);
        return;
      }
      if (h !== "") {
        activeFileToken = 0;
        setText(h);
        if (mentionsPsbt(h)) {
          void decodePsbtTextLocally(h);
        } else {
          psbtReqGen++;
          setPsbtLoading(false);
          setLocalPsbt(null);
        }
        return;
      }
      if (f !== 0 && f === activeFileToken) {
        return;
      }
      const kept = longPastes.get(f);
      if (kept !== undefined) {
        activeFileToken = f;
        setText(kept);
        void decodePsbtTextLocally(kept);
        return;
      }
      activeFileToken = 0;
      psbtReqGen++;
      setText("");
      setPsbtLoading(false);
      setLocalPsbt(null);
    },
  );

  const [answer, { refetch }] = createRequest(
    () => {
      if (localPsbt() !== null || psbtLoading()) return false;
      const s = pasted();
      if (s === "" || mentionsPsbt(s)) return false;
      return s;
    },
    async (s, signal): Promise<Decoded | TxAnswer> => {
      const p = readPasted(s);
      if (p.kind === "hex") {
        // A failed config read is asked again, and kept for the broadcast page: never a guessed network.
        const config = (await loadConfig()) ?? (await readConfig());
        const network = config?.networks[0];
        if (network === undefined)
          throw new ApiError(0, "The server's networks could not be read.");
        const v = await postApp<unknown>(network, "/tx/check", p.hex, { signal });
        const c = readChecked(v);
        if (c === null) throw new ApiError(0, "The answer could not be read.");
        return { ...c, kind: "tx", network, hex: p.hex, broadcast: config?.broadcast === true };
      }
      const v = await postApp<unknown>("mainnet", "/decode", s, { signal });
      if (!isDecoded(v)) throw new ApiError(0, "The answer could not be read.");
      return v;
    },
  );

  const openFile = async (file: File) => {
    const mine = ++psbtReqGen;
    const token = ++nextFileToken;
    activeFileToken = token;
    setText("");
    // Tag the current history entry with an opaque token (never PSBT bytes) so Back to an earlier
    // empty `/decode` entry always produces a state change that clears the uploaded file view.
    navigate(onNetwork("mainnet", paths.decode()), { replace: true, state: { psbtFile: token } });
    // Allow raw binary `.psbt` files (up to 1 MB) and Base64/Hex text `.psbt` files (up to 2 MB).
    if (file.size > MAX_PSBT_FILE_BYTES) {
      setPsbtLoading(false);
      setLocalPsbt({
        name: file.name,
        result: {
          ok: false,
          code: "too_large",
          message: "This file is larger than the 1 MB PSBT limit.",
        },
      });
      return;
    }
    setPsbtLoading(true);
    setLocalPsbt(null);
    try {
      const [buf, mod] = await Promise.all([file.arrayBuffer(), import("./psbt")]);
      if (mine !== psbtReqGen) return;
      const bytes = new Uint8Array(buf);
      const isBinaryMagic =
        bytes.length >= 5 &&
        bytes[0] === 0x70 &&
        bytes[1] === 0x73 &&
        bytes[2] === 0x62 &&
        bytes[3] === 0x74 &&
        bytes[4] === 0xff;
      let result: PsbtParseResult;
      if (isBinaryMagic) {
        result = mod.parsePsbtBytes(bytes, "file");
      } else {
        const asText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        result = mentionsPsbt(asText)
          ? mod.parsePsbtText(asText)
          : mod.parsePsbtBytes(bytes, "file");
      }
      if (result.ok) {
        const viewMod = await import("./PsbtResult");
        if (mine !== psbtReqGen) return;
        setLocalPsbt({ name: file.name, result, View: viewMod.PsbtResult });
      } else {
        setLocalPsbt({ name: file.name, result });
      }
    } catch {
      if (mine !== psbtReqGen) return;
      setLocalPsbt({
        name: file.name,
        result: {
          ok: false,
          code: "malformed",
          message: "Could not read this file.",
        },
      });
    } finally {
      if (mine === psbtReqGen) setPsbtLoading(false);
    }
  };

  // Handle `.psbt` file drops anywhere on the form (preventing browser tab navigation) and always
  // clear drag highlighting even when plain text is dropped instead of a file.
  onSettled(() => {
    const el = formEl;
    if (!el) return undefined;
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        setDragging(true);
      }
    };
    const onDragLeave = (e: DragEvent) => {
      if (!el.contains(e.relatedTarget as Node | null)) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      setDragging(false);
      const f = e.dataTransfer?.files[0];
      if (!f) return;
      e.preventDefault();
      void openFile(f);
    };
    el.addEventListener("dragover", onDragOver);
    el.addEventListener("dragleave", onDragLeave);
    el.addEventListener("drop", onDrop);
    return () => {
      el.removeEventListener("dragover", onDragOver);
      el.removeEventListener("dragleave", onDragLeave);
      el.removeEventListener("drop", onDrop);
    };
  });

  const go = () => {
    const s = text().trim();
    if (s === "") return;
    if (mentionsPsbt(s)) {
      activeFileToken = 0;
      // Never write PSBTs into the URL fragment (browser history sync) or send to the server.
      if (s === statePsbt() && location.hash === "") {
        void decodePsbtTextLocally(s);
      } else if (s.length > MAX_STATE_PSBT) {
        // Too big for history state (Firefox refuses about 2 MB): mark the entry with a token, as
        // a file is, and decode here, so the parser's own size error still shows.
        const token = ++nextFileToken;
        activeFileToken = token;
        longPastes.set(token, s);
        for (const old of longPastes.keys()) {
          if (longPastes.size <= KEPT_LONG_PASTES) break;
          longPastes.delete(old);
        }
        navigate(onNetwork("mainnet", paths.decode()), { state: { psbtFile: token } });
        void decodePsbtTextLocally(s);
      } else {
        navigate(onNetwork("mainnet", paths.decode()), { state: { psbt: s } });
      }
      return;
    }
    activeFileToken = 0;
    psbtReqGen++;
    setPsbtLoading(false);
    setLocalPsbt(null);
    if (s === pasted()) {
      refetch();
    } else {
      // On no network: `onNetwork` leaves the decoder's path as it is, under the base path.
      navigate(onNetwork("mainnet", paths.decode(s)));
    }
  };

  return (
    <div class="wrap dec">
      <h1>Decode</h1>
      <form
        ref={(el) => (formEl = el)}
        class={["panel dec__form", { "is-dragging": dragging() }]}
        novalidate
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <textarea
          class="dec__input mono"
          name="paste"
          rows="3"
          aria-label="Transaction, PSBT, invoice, offer, LNURL or address"
          placeholder="Paste a transaction, PSBT (Base64 or hex), invoice, offer, LNURL or address"
          autocomplete="off"
          spellcheck={false}
          autocapitalize="off"
          value={text()}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              go();
            }
          }}
        />
        <div class="dec__actions">
          <button class="btn btn--accent dec__go" type="submit">
            Decode
          </button>
          <label class="btn dec__file">
            Open .psbt file
            <input
              class="visually-hidden"
              type="file"
              accept=".psbt,application/octet-stream,text/plain"
              onChange={(e) => {
                const f = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (f) void openFile(f);
              }}
            />
          </label>
        </div>
      </form>
      <Show
        when={pasted() !== "" || localPsbt() !== null || psbtLoading()}
        fallback={
          <p class="dec__line">
            Raw transactions, PSBTs (Base64, hex or .psbt file), BOLT 11 and 12, LNURL, Lightning
            and Ark addresses.
          </p>
        }
      >
        <Switch>
          <Match when={psbtLoading()}>
            <Loading label="Decoding PSBT locally" />
          </Match>
          <Match when={localPsbt()}>
            {(loaded) => (
              <Show
                when={loaded().result.ok ? loaded() : null}
                fallback={
                  <Empty
                    title={
                      loaded().result.ok
                        ? ""
                        : (loaded().result as Extract<PsbtParseResult, { ok: false }>).message
                    }
                  />
                }
              >
                {(okLoaded) => (
                  <>
                    {(() => {
                      const entry = okLoaded();
                      const View = entry.View;
                      return View && entry.result.ok ? (
                        <View psbt={entry.result} fileName={entry.name || undefined} />
                      ) : null;
                    })()}
                  </>
                )}
              </Show>
            )}
          </Match>
          <Match when={answer.state === "errored"}>
            <Show
              when={!failure(answer.error).final}
              fallback={<Empty title={failure(answer.error).title} />}
            >
              <ErrorState
                title={failure(answer.error).title}
                error={answer.error}
                retry={refetch}
              />
            </Show>
          </Match>
          <Match when={answer.loading || answer.latest === undefined}>
            <Loading label="Decoding" />
          </Match>
          {/* Keyed: a new answer is a new result, so its network's scope is set afresh. */}
          <Match when={answer.latest?.kind === "tx" && answer.latest} keyed>
            {(t) => <TxResult t={t} />}
          </Match>
          <Match when={answer.latest?.kind !== "tx" && answer.latest}>
            {(d) => <Result d={d()} current={() => text().trim() === pasted()} />}
          </Match>
        </Switch>
      </Show>
    </div>
  );
}

/** A raw transaction as the network it was checked on reads it. */
type TxAnswer = Checked & { kind: "tx"; network: Network; hex: string; broadcast: boolean };

function TxResult(props: { t: TxAnswer }) {
  return (
    <article class="dec-result" aria-label="Decoded">
      <NetworkScope value={props.t.network}>
        <header class="dec-result__head">
          <h2 class="dec-result__kind">Transaction</h2>
          <span class="dec-net" data-net={props.t.network}>
            {NETWORK_NAMES[props.t.network]}
          </span>
        </header>
        <CheckedTx
          c={props.t}
          hex={props.t.hex}
          enabled={false}
          action={
            props.t.broadcast && props.t.known === null ? (
              // The hex goes in the history entry's state, never in the URL.
              <Link
                class="dec-result__to"
                href={paths.push()}
                state={JSON.stringify({ hex: props.t.hex })}
              >
                Broadcast
              </Link>
            ) : undefined
          }
        />
      </NetworkScope>
    </article>
  );
}

/** `current`: the box still holds the decoded string; an edit stops asking its service. */
function Result(props: { d: Decoded; current: () => boolean }) {
  return (
    <article class="dec-result" aria-label="Decoded">
      <header class="dec-result__head">
        <h2 class="dec-result__kind">{kindName(props.d)}</h2>
        <span class="dec-net" data-net={props.d.network ?? "any"}>
          {networkName(props.d.network)}
        </span>
      </header>
      <Switch>
        <Match when={props.d.kind === "bolt11" && props.d}>{(d) => <InvoiceBody d={d()} />}</Match>
        <Match when={props.d.kind === "offer" && props.d}>{(d) => <OfferBody d={d()} />}</Match>
        <Match when={props.d.kind === "refund" && props.d}>{(d) => <RefundBody d={d()} />}</Match>
        <Match when={props.d.kind === "lnurl" && props.d}>
          {(d) => <LnurlBody d={d()} current={props.current} />}
        </Match>
        <Match when={props.d.kind === "lightning_address" && props.d}>
          {(d) => (
            <>
              <p class="dec-figure dec-figure--text">
                <bdi>{d().name}</bdi>@<strong>{d().domain}</strong>
              </p>
              <Facts>
                <Fact label="Asks">
                  <Url url={d().url} host={d().domain} />
                </Fact>
              </Facts>
              <Show when={props.current()}>
                <FromService d={d()} />
              </Show>
            </>
          )}
        </Match>
        <Match
          when={props.d.kind === "ark_address" && props.d.implementation === "bark" && props.d}
        >
          {(d) => <BarkBody d={d()} />}
        </Match>
        <Match
          when={props.d.kind === "ark_address" && props.d.implementation === "arkade" && props.d}
        >
          {(a) => (
            <Facts>
              <Fact label="Server key">
                <Hash value={a().server_key} copyLabel="Copy the server key" />
              </Fact>
              <Fact label="Output key">
                <Hash value={a().p2tr_key} copyLabel="Copy the output key" />
              </Fact>
              <Fact label="Script">
                <Hash value={a().script} copyLabel="Copy the script" />
              </Fact>
            </Facts>
          )}
        </Match>
      </Switch>
    </article>
  );
}

function Facts(props: { children: JSX.Element }) {
  return <dl class="dec-facts">{props.children}</dl>;
}

function Fact(props: { label: string; children: JSX.Element; wide?: boolean }) {
  return (
    <div class={props.wide === true ? "dec-fact dec-fact--wide" : "dec-fact"}>
      <dt>{props.label}</dt>
      <dd>{props.children}</dd>
    </div>
  );
}

/** Free text from the string: isolated, wrapping anywhere. */
function Said(props: { text: string }) {
  return <bdi class="dec-said">{props.text}</bdi>;
}

/** From 1 BTC an amount in whole sats reads in BTC, exact, its sats in the title. */
const BTC_FROM_MSAT = 100_000_000_000;

/** An amount, the figure the result leads with: sats (to the msat), or BTC from 1 BTC. */
function Figure(props: { msat: number | null }) {
  return (
    <Show when={props.msat !== null} fallback={<p class="dec-figure">Any amount</p>}>
      <Show
        when={(props.msat ?? 0) < BTC_FROM_MSAT || (props.msat ?? 0) % 1000 !== 0}
        fallback={
          <p class="dec-figure">
            <Amount sats={(props.msat ?? 0) / 1000} wrap />
          </p>
        }
      >
        <p
          class="dec-figure dec-figure--sats num"
          // The characters it cannot break inside: its whole sats and point (Decode.css).
          style={{ "--whole": sats(props.msat ?? 0).split(".")[0]?.length ?? 1 }}
        >
          <SatsText text={sats(props.msat ?? 0)} /> <span class="dec-figure__unit">sats</span>
        </p>
      </Show>
    </Show>
  );
}

/** Sats to the msat, free to break after its point (`1 000 000 000.` `001`) where it must. */
function SatsText(props: { text: string }) {
  const parts = () => props.text.split(".");
  return (
    <>
      {parts()[0]}
      <Show when={parts()[1]}>
        {(rest) => (
          <>
            .<wbr />
            {rest()}
          </>
        )}
      </Show>
    </>
  );
}

/** "Expires in 42 min" or "Expired 3 days ago": only this text follows the clock. */
function Expiry(props: { at: number }) {
  const now = useNow();
  return (
    <span class={now() < props.at ? "dec-expiry" : "dec-expiry dec-expiry--past"}>
      {now() < props.at
        ? `Expires in ${formatRelative(now(), props.at, { suffix: false })}`
        : `Expired ${formatRelative(props.at, now())}`}
    </span>
  );
}

/** A node key: a link to this site's node page when the matching graph knows it, else the key. */
function Key(props: { k: KeyRef; names: Network | null; label: string }) {
  // The server's index cleaned it (docs/LIGHTNING.md "Search"): isolated and cut by CSS here.
  const name = () => (props.k.alias?.trim() ? props.k.alias : null);
  return (
    <Show
      when={props.k.known === true && props.names}
      fallback={<Hash value={props.k.key} copyLabel={`Copy the ${props.label}`} />}
    >
      {(n) => (
        <span class="dec-node">
          <a class="dec-node__name" href={onNetwork(n(), paths.lightningNode(props.k.key))}>
            <Show when={name()} fallback={<span class="dec-none">No name</span>}>
              {(a) => (
                <bdi class="dec-node__alias" title={a()}>
                  {a()}
                </bdi>
              )}
            </Show>
          </a>
          <span class="dec-node__key mono" title={props.k.key}>
            {truncateMiddle(props.k.key, 8, 6)}
          </span>
        </span>
      )}
    </Show>
  );
}

/** A short channel id, linked when the matching graph holds it as public. */
function Channel(props: { c: ChannelRef; names: Network | null }) {
  return (
    <Show
      when={props.c.known === true && props.names}
      fallback={
        <span class="dec-chan">
          <span class="dec-chan__id mono">
            <Scid id={props.c.scid} />
          </span>
          <CopyButton value={props.c.scid} label="Copy the channel ID" />
        </span>
      }
    >
      {(n) => (
        <a
          class="dec-chan__id mono"
          // The id whole: the line-break points would read as spaces.
          aria-label={props.c.scid}
          href={onNetwork(n(), paths.lightningChannel(props.c.scid))}
        >
          <Scid id={props.c.scid} />
        </a>
      )}
    </Show>
  );
}

/** A channel id that wraps after an "x", never inside one of its numbers. */
function Scid(props: { id: string }) {
  return (
    <For each={props.id.split("x")}>
      {(part, i) => (
        <>
          {i() > 0 ? "x" : ""}
          {i() > 0 ? <wbr /> : null}
          {part}
        </>
      )}
    </For>
  );
}

/** A URL as text, never a link, its host set apart, with a copy button. */
function Url(props: { url: string; host: string }) {
  const parts = () => splitHost(props.url, props.host);
  return (
    <span class="dec-url">
      <span class="dec-url__text mono">
        {parts()[0]}
        <strong class="dec-url__host">{parts()[1]}</strong>
        {parts()[2]}
      </span>
      <CopyButton value={props.url} label="Copy the URL" />
    </span>
  );
}

function Features(props: { list: Feature[] }) {
  return (
    <ul class="dec-chips">
      <For each={props.list}>
        {(f) => (
          <li class={f.name === null && f.required ? "dec-chip dec-chip--warn" : "dec-chip"}>
            {f.name ?? `Bit ${f.bit}`}
            {f.required ? "" : " (optional)"}
          </li>
        )}
      </For>
    </ul>
  );
}

function Paths(props: { paths: PathRef[]; names: Network | null }) {
  return (
    <ol class="dec-list">
      <For each={props.paths}>
        {(p) => (
          <li class="dec-hop">
            <Show when={p.node}>
              {(k) => <Key k={k()} names={props.names} label="entry node key" />}
            </Show>
            <Show when={p.channel}>
              {(c) => (
                <>
                  <Channel c={c()} names={props.names} />
                  <span class="dec-muted">end {(p.direction ?? 0) + 1}</span>
                </>
              )}
            </Show>
            <span class="dec-muted">
              blinded, <span class="num">{groupDigits(p.hops)} hops</span>
            </span>
          </li>
        )}
      </For>
    </ol>
  );
}

function Named(props: { names: Network | null }) {
  return (
    <Show when={props.names}>
      {(n) => <p class="dec-line">Names from this server's {NETWORK_NAMES[n()]} graph.</p>}
    </Show>
  );
}

function InvoiceBody(props: { d: Invoice }) {
  const d = () => props.d;
  return (
    <>
      <div class="dec-top">
        <Figure msat={d().amount_msat} />
        <Expiry at={d().created + d().expiry} />
      </div>
      <Facts>
        <Show
          when={d().description !== null}
          fallback={
            <Fact label="Description hash">
              <Hash value={d().description_hash ?? ""} copyLabel="Copy the description hash" />
            </Fact>
          }
        >
          <Fact label="Description" wide>
            <Said text={d().description ?? ""} />
          </Fact>
        </Show>
        <Fact label={d().payee_named ? "Payee" : "Payee, from the signature"}>
          <Key k={d().payee} names={d().names} label="payee key" />
        </Fact>
        <Fact label="Created">
          <TimeUtc time={d().created} />
        </Fact>
        <Fact label="Expires">
          <TimeUtc time={d().created + d().expiry} />
        </Fact>
        <Fact label="Payment hash">
          <Hash value={d().payment_hash} copyLabel="Copy the payment hash" />
        </Fact>
        <Fact label="Final time lock">
          <span class="num">{groupDigits(d().min_final_cltv)} blocks</span>
        </Fact>
        <Show when={d().fallbacks.length > 0}>
          <Fact label="On-chain fallback">
            <For each={d().fallbacks}>
              {(a) => <Hash value={a} copyLabel="Copy the fallback address" />}
            </For>
          </Fact>
        </Show>
        <Show when={d().features.length > 0}>
          <Fact label="Features" wide>
            <Features list={d().features} />
          </Fact>
        </Show>
      </Facts>
      <Show when={d().hints.length > 0}>
        <section class="dec-section" aria-label="Route hints">
          <h3>Route hints</h3>
          <Named names={d().names} />
          <For each={d().hints}>
            {(hint) => (
              <ol class="dec-list dec-hops">
                <For each={hint}>
                  {(h) => (
                    <li class="dec-hop">
                      <Key k={h.node} names={d().names} label="hop's node key" />
                      <Channel c={h.channel} names={d().names} />
                      <span class="dec-muted">
                        <span class="num">{groupDigits(h.fee_ppm)} ppm</span> +{" "}
                        <span class="num">{groupDigits(h.base_fee_msat)} msat</span>,{" "}
                        <span class="num">{groupDigits(h.cltv_delta)} blocks</span>
                      </span>
                    </li>
                  )}
                </For>
              </ol>
            )}
          </For>
        </section>
      </Show>
    </>
  );
}

function quantity(q: "one" | "any" | number | null): string {
  if (q === null || q === "one") return "One";
  if (q === "any") return "Any number";
  return `Up to ${groupDigits(q)}`;
}

const isCurrency = (p: Offer["amount"]) => p !== null && "currency" in p;

/** An offer's amount: in sats, or in the currency it names. */
function Price(props: { p: NonNullable<Offer["amount"]> }) {
  return (
    <>
      {"msat" in props.p ? (
        <Figure msat={props.p.msat} />
      ) : (
        <p class="dec-figure num">
          {groupDigits(props.p.amount)} <span class="dec-figure__unit">{props.p.currency}</span>
        </p>
      )}
    </>
  );
}

function OfferBody(props: { d: Offer }) {
  const d = () => props.d;
  const amount = () => d().amount;
  return (
    <>
      <div class="dec-top">
        <Show when={amount()} fallback={<p class="dec-figure">Any amount</p>}>
          {(a) => <Price p={a()} />}
        </Show>
        <Show when={d().expires}>{(at) => <Expiry at={at()} />}</Show>
      </div>
      <Facts>
        <Show when={d().description}>
          {(t) => (
            <Fact label="Description" wide>
              <Said text={t()} />
            </Fact>
          )}
        </Show>
        <Show when={d().issuer}>
          {(t) => (
            <Fact label="Issuer" wide>
              <Said text={t()} />
            </Fact>
          )}
        </Show>
        <Fact label="Items">{quantity(d().quantity)}</Fact>
        <Show when={d().signing_key}>
          {(k) => (
            <Fact label="Signing key">
              <Key k={k()} names={d().names} label="signing key" />
            </Fact>
          )}
        </Show>
        <Show when={d().expires}>
          {(at) => (
            <Fact label="Expires">
              <TimeUtc time={at()} />
            </Fact>
          )}
        </Show>
        <Show when={d().chains.length > 1 || d().network === null}>
          <Fact label="Chains" wide>
            <For each={d().chains}>{(c) => <Hash value={c} copy={false} />}</For>
          </Fact>
        </Show>
        <Show when={d().features.length > 0}>
          <Fact label="Features" wide>
            <Features list={d().features} />
          </Fact>
        </Show>
      </Facts>
      <Show when={d().paths.length > 0}>
        <section class="dec-section" aria-label="Blinded paths">
          <h3>Blinded paths</h3>
          <Named names={d().names} />
          <Paths paths={d().paths} names={d().names} />
        </section>
      </Show>
      <Show when={isCurrency(amount())}>
        <More label="About the amount">
          <p>A currency amount is in its smallest unit: cents for USD.</p>
        </More>
      </Show>
    </>
  );
}

function RefundBody(props: { d: Refund }) {
  const d = () => props.d;
  return (
    <>
      <div class="dec-top">
        <Figure msat={d().amount_msat} />
        <Show when={d().expires}>{(at) => <Expiry at={at()} />}</Show>
      </div>
      <Facts>
        <Fact label="Description" wide>
          <Said text={d().description} />
        </Fact>
        <Show when={d().issuer}>
          {(t) => (
            <Fact label="Issuer" wide>
              <Said text={t()} />
            </Fact>
          )}
        </Show>
        <Show when={d().payer_note}>
          {(t) => (
            <Fact label="Payer's note" wide>
              <Said text={t()} />
            </Fact>
          )}
        </Show>
        <Fact label="Items">{groupDigits(d().quantity ?? 1)}</Fact>
        <Fact label="Payer key">
          <Hash value={d().payer_key} copyLabel="Copy the payer key" />
        </Fact>
      </Facts>
      <Show when={d().paths.length > 0}>
        <section class="dec-section" aria-label="Blinded paths">
          <h3>Blinded paths</h3>
          <Paths paths={d().paths} names={d().names} />
        </section>
      </Show>
    </>
  );
}

function LnurlBody(props: { d: Lnurl; current: () => boolean }) {
  const d = () => props.d;
  return (
    <>
      <p class="dec-figure dec-figure--text">
        <strong>{d().host}</strong>
      </p>
      <Facts>
        <Fact label="URL" wide>
          <Url url={d().url} host={d().host} />
        </Fact>
        <Show when={d().k1}>
          {(k) => (
            <Fact label="k1">
              <Hash value={k()} copyLabel="Copy k1" />
            </Fact>
          )}
        </Show>
      </Facts>
      <Show when={props.current()}>
        <FromService d={d()} />
      </Show>
    </>
  );
}

/**
 * What the service a decoded LNURL or Lightning address names says of itself: one GET from this
 * browser (`service.ts`), never for a login link and never its callback.
 */
function FromService(props: { d: Decoded }) {
  const p = () => plan(props.d);
  const host = () => {
    const x = p();
    return x !== null && "ask" in x ? x.host : "";
  };
  const [answer] = createRequest(
    () => {
      const x = p();
      return x !== null && "ask" in x ? x.ask : false;
    },
    (url, signal) => ask(url, signal),
  );
  return (
    <Show when={p()}>
      {(x) => (
        <section class="dec-section" aria-label="From the service">
          <h3>From the service</h3>
          <Switch>
            <Match when={"skip" in x()}>
              <p class="dec-line">Not asked: only public HTTPS services are.</p>
            </Match>
            <Match when={answer.state === "errored"}>
              <Show
                when={answer.error instanceof AskError && answer.error.why === "timeout"}
                fallback={
                  <>
                    <p class="dec-line">Could not ask {host()}</p>
                    <More label="Why">
                      <p>
                        A service that does not let other websites ask it looks the same here as one
                        that is down.
                      </p>
                    </More>
                  </>
                }
              >
                <p class="dec-line">No answer from {host()} in time</p>
              </Show>
            </Match>
            <Match when={answer.loading || answer.latest === undefined}>
              <p class="dec-line" role="status">
                Asking {host()}
              </p>
            </Match>
            <Match when={answer.latest !== undefined}>
              <ServiceFacts a={read(answer.latest, host())} />
            </Match>
          </Switch>
        </section>
      )}
    </Show>
  );
}

/** The service's answer, each figure only when it gave it. Its words are text, never markup. */
function ServiceFacts(props: { a: Answer }) {
  const a = () => props.a;
  const range = () => {
    const { min, max } = a();
    if (min === undefined || max === undefined) return undefined;
    return min === max ? [max] : [min, max];
  };
  return (
    <Switch>
      <Match when={a().error !== undefined}>
        <p class="dec-line">
          Refused: <bdi class="dec-said dec-said--inline">{a().error}</bdi>
        </p>
      </Match>
      <Match when={a().tag === undefined}>
        <p class="dec-line">Not an answer this page reads.</p>
      </Match>
      <Match when={a().tag}>
        {(tag) => (
          <Facts>
            <Fact label="Kind">{TAG_NAMES[tag()]}</Fact>
            <Show when={range()}>
              {(r) => (
                <Fact label={tag() === "withdrawRequest" ? "Gives" : "Takes"}>
                  <For each={r()}>
                    {(m, i) => (
                      <>
                        {i() > 0 ? " – " : ""}
                        <span class="num">
                          {sats(m)}
                          {i() === r().length - 1 ? " sats" : ""}
                        </span>
                      </>
                    )}
                  </For>
                </Fact>
              )}
            </Show>
            <Show when={a().description}>
              {(t) => (
                <Fact label="Description" wide>
                  <Said text={t()} />
                </Fact>
              )}
            </Show>
            <Show when={a().longDescription}>
              {(t) => (
                <Fact label="Long description" wide>
                  <Said text={t()} />
                </Fact>
              )}
            </Show>
            <Show when={a().identifier}>
              {(t) => (
                <Fact label="Identifier">
                  <Said text={t()} />
                </Fact>
              )}
            </Show>
            <Show when={a().comment}>
              {(c) => (
                <Fact label="Comment">
                  <span class="num">up to {groupDigits(c())} characters</span>
                </Fact>
              )}
            </Show>
            <Show when={a().callbackHost}>
              {(h) => (
                <Fact label="Next step goes to">
                  <strong class="dec-url__host">{h()}</strong>
                  <Show when={a().otherHost}>
                    {" "}
                    <span class="dec-chip dec-chip--warn">Other host</span>
                  </Show>
                </Fact>
              )}
            </Show>
            <Show when={a().uri}>
              {(u) => (
                <Fact label="Node" wide>
                  <span class="dec-url">
                    <span class="dec-url__text mono">{u()}</span>
                    <CopyButton value={u()} label="Copy the node URI" />
                  </span>
                </Fact>
              )}
            </Show>
          </Facts>
        )}
      </Match>
    </Switch>
  );
}

function BarkBody(props: { d: Bark }) {
  const d = () => props.d;
  return (
    <Facts>
      <Fact label="Server">
        <Hash value={d().ark_id} copyLabel="Copy the server ID" />
      </Fact>
      <Fact label="Policy">{d().policy}</Fact>
      <Show when={d().user_key}>
        {(k) => (
          <Fact label="Owner key">
            <Hash value={k()} copyLabel="Copy the owner key" />
          </Fact>
        )}
      </Show>
      <Fact label="Delivery" wide>
        <ul class="dec-chips">
          <For each={d().delivery}>
            {(x) => (
              <li class="dec-chip">
                {x.kind === "mailbox"
                  ? "Mailbox"
                  : x.kind === "server"
                    ? "Server"
                    : `Type ${x.type ?? "?"}`}
              </li>
            )}
          </For>
        </ul>
      </Fact>
    </Facts>
  );
}
