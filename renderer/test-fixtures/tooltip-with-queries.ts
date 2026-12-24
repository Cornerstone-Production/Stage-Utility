// tooltip-with-queries.ts — the app's TooltipProvider with a React Query client under it.
//
// A page test mounts a section the way the app does, and a section that reads through a
// shared query (the History milestones) needs the client the app puts above it. This is the
// ui TooltipProvider under a fresh client per mount: no retries, so a failed read is
// answered at once, and no cache kept once nothing reads it, so one test's list cannot
// answer the next.
//
// Import it where a test would import TooltipProvider from components/ui, after the DOM is
// installed.

import { createElement, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { TooltipProvider as UiTooltipProvider } from "../components/ui/tooltip-provider";

export function TooltipProvider({ children }: { children?: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }));
  return createElement(QueryClientProvider, { client }, createElement(UiTooltipProvider, null, children));
}
