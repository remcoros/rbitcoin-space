// The route table. Each page declares its own routes in pages/<page>/routes.ts; add new pages here once.
import type { RouteDefinition } from "@solidjs/router";
import { routes as address } from "./pages/address/routes";
import { routes as ark } from "./pages/ark/routes";
import { routes as block } from "./pages/block/routes";
import { routes as decode } from "./pages/decode/routes";
import { routes as faucet } from "./pages/faucet/routes";
import { routes as fees } from "./pages/fees/routes";
import { routes as blocks } from "./pages/blocks/routes";
import { routes as home } from "./pages/home/routes";
import { routes as lightning } from "./pages/lightning/routes";
import { routes as mempool } from "./pages/mempool/routes";
import { routes as mining } from "./pages/mining/routes";
import { routes as nodes } from "./pages/nodes/routes";
import { routes as notFound } from "./pages/not-found/routes";
import { routes as projected } from "./pages/projected/routes";
import { routes as push } from "./pages/push/routes";
import { routes as timestamp } from "./pages/timestamp/routes";
import { routes as tv } from "./pages/tv/routes";
import { routes as tx } from "./pages/tx/routes";

/** Every page, on every network: mainnet at the root, the others under their prefix. */
export const routes: RouteDefinition[] = [
  // Pages that are the same on every network have one path, outside the prefixes.
  ...decode,
  ...faucet,
  {
    path: ["/", "/signet", "/testnet4", "/testnet5", "/shrincsnet", "/regtest"],
    children: [
      ...home,
      ...projected,
      ...block,
      ...blocks,
      // Before `/tx/:txid`, which would otherwise read "push" as a txid.
      ...push,
      ...tx,
      ...address,
      ...mining,
      ...nodes,
      ...lightning,
      ...ark,
      ...mempool,
      ...fees,
      ...timestamp,
      ...tv,
      ...notFound,
    ],
  },
];
