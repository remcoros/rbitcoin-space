// The Overview's map, apart from the page so the world's outlines load only where it is drawn.
import { createMemo, For, Show } from "solid-js";
import { type Column, DataTable } from "../../components/DataTable";
import { More } from "../../components/More";
import { groupDigits } from "../../lib/format";
import { byCountry, type Distribution } from "./distribution";
import { percent } from "./endpoints";
import { band, GRATICULE, legend, outlines } from "./world";
import "./Geography.css";

type Country = ReturnType<typeof byCountry>[number];

/**
 * Where a round's reached IPv4 and IPv6 endpoints are: the world shaded by share, the three
 * largest countries, and every country as a table for whoever cannot read the shading.
 */
export default function PublicMap(props: { reached: Distribution; edition: string }) {
  const countries = createMemo(() => byCountry(props.reached, undefined));
  const placed = createMemo(() => countries().reduce((sum, row) => sum + row.count, 0));
  const total = () => placed() + props.reached.unknown_country;
  const share = (n: number) => (total() === 0 ? 0 : (100 * n) / total());
  const columns: Column<Country>[] = [
    { header: "Country", cell: (row) => row.label },
    { header: "Endpoints", numeric: true, cell: (row) => groupDigits(row.count) },
    { header: "Share", numeric: true, cell: (row) => percent(share(row.count)) },
  ];
  return (
    <div class="geo public__atlas">
      <p>
        <strong>{groupDigits(placed())}</strong> of {groupDigits(total())} IPv4 and IPv6{" "}
        {total() === 1 ? "endpoint" : "endpoints"} placed in {countries().length}{" "}
        {countries().length === 1 ? "country" : "countries"}.
      </p>
      <svg class="geo__world" viewBox="0 0 1000 456" aria-hidden="true">
        <path class="geo__grid" d={GRATICULE} />
        <For each={outlines}>
          {([code, path]) => (
            <path d={path} data-band={band(share(props.reached.countries[code] ?? 0))} />
          )}
        </For>
      </svg>
      <div class="geo__legend">
        <For each={legend}>
          {(label, i) => (
            <span>
              <i data-band={i()} />
              {label}
            </span>
          )}
        </For>
      </div>
      <Show when={countries().length > 0}>
        <ol class="public__top">
          <For each={countries().slice(0, 3)} keyed={(row) => row.code}>
            {(row) => (
              <li>
                <span>{row().label}</span>
                <b class="mono">{groupDigits(row().count)}</b>
                <span class="mono">{percent(share(row().count))}</span>
              </li>
            )}
          </For>
        </ol>
        <More
          label={countries().length === 1 ? "The country" : `All ${countries().length} countries`}
        >
          <DataTable
            caption="Reached IPv4 and IPv6 endpoints by country"
            columns={columns}
            rows={countries()}
          />
        </More>
      </Show>
      <div class="geo__line geo__credits">
        <span>
          <a rel="noopener noreferrer" href="https://db-ip.com/">
            IP Geolocation by DB-IP
          </a>{" "}
          · {props.edition} edition
        </span>
        <a rel="noopener noreferrer" href="https://www.naturalearthdata.com/">
          Map by Natural Earth
        </a>
      </div>
    </div>
  );
}
