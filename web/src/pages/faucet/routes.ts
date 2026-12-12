import type { RouteDefinition } from "@solidjs/router";
import { lazy } from "solid-js";

// Only this network hosts the faucet. Other networks keep their normal not-found route.
export const routes: RouteDefinition[] = [
  { path: "/testnet5/faucet", component: lazy(() => import("./FaucetPage")) },
];
