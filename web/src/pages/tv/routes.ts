import type { RouteDefinition } from "@solidjs/router";
import { lazy } from "solid-js";

export const routes: RouteDefinition[] = [
  // It fills the screen on its own: the shell draws no header or footer round it.
  { path: "/tv", component: lazy(() => import("./TvPage")), info: { bare: true } },
];
