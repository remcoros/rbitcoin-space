// The public network's Geography view, apart from the page so the world's outlines load only here.
import { createMemo, Show } from "solid-js";
import { More } from "../../components/More";
import { SectionHeader } from "../../components/SectionHeader";
import { groupDigits } from "../../lib/format";
import { Atlas } from "./Atlas";
import { Credits } from "./Credits";
import { measure } from "./distribution";
import { percent } from "./endpoints";
import { endpoints, type Round, share } from "./public";
import { Floor } from "./PublicParts";
import "./Geography.css";

/**
 * Where the latest round's reached endpoints are, by country and by network, and how much of them
 * the largest hold. The report places the latest round alone, so nothing here changes over time.
 */
export default function PublicGeography(props: { round: Round }) {
  const tor = () => props.round.families.onion;
  return (
    <Show
      when={props.round.geography}
      fallback={
        <section class="panel public__result">
          <h2>Where they are</h2>
          <p>
            This round was kept before locations were recorded. The next round places its endpoints.
          </p>
        </section>
      }
    >
      {(geography) => {
        const focus = createMemo(() => measure(geography().reached));
        // A round that reached no IPv4 or IPv6 endpoint has nothing to take a share of.
        const of = (count: number) =>
          focus().total === 0
            ? "No endpoints to take a share of"
            : `${percent(share(count, focus().total))} of these endpoints`;
        return (
          <>
            <Floor complete={props.round.complete} />
            <Atlas
              current={geography().reached}
              set="reached IPv4 and IPv6"
              note={
                tor().measured && tor().reached > 0
                  ? `Only IPv4 and IPv6 endpoints can be placed: the ${groupDigits(tor().reached)} reached over Tor ${tor().reached === 1 ? "is" : "are"} left out.`
                  : "Only IPv4 and IPv6 endpoints can be placed."
              }
            />
            <section>
              <SectionHeader title="Concentration">In the latest round</SectionHeader>
              <dl class="public__tiles">
                <div>
                  <dt>Countries</dt>
                  <dd>{groupDigits(focus().countries)}</dd>
                  <dd>
                    {groupDigits(focus().placed)} of {endpoints(focus().total)} placed
                  </dd>
                </div>
                <div>
                  <dt>Top 5 countries</dt>
                  <dd>{groupDigits(focus().top_five_countries)}</dd>
                  <dd>{of(focus().top_five_countries)}</dd>
                </div>
                <div>
                  <dt>Top 5 networks</dt>
                  <dd>{groupDigits(focus().top_five_networks)}</dd>
                  <dd>{of(focus().top_five_networks)}</dd>
                </div>
              </dl>
            </section>
            <More label="How to read these figures">
              <p>
                Each reached address and port counts once. An IP address is placed by a database
                bundled with this server, so locations are approximate, and an endpoint behind a VPN
                or a hosting provider is where its address is registered. Tor endpoints have no
                location to look up.
              </p>
              <p>
                Networks are autonomous systems, named by AS number. The registered organization can
                differ from the hosting provider, and one network can serve many independent
                operators. The report names the 32 largest networks of a round and adds the rest up.
              </p>
              <p>
                Shares include the endpoints with an unknown location or network. Some small
                territories appear in the list and not on the map.
              </p>
            </More>
            <Credits edition={geography().edition} />
          </>
        );
      }}
    </Show>
  );
}
