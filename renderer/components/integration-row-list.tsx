// integration-row-list.tsx — the shell the integration panels that hold a list of
// targets draw: OSC targets and wireless connections use IntegrationRowList whole;
// RossTalk keeps its own card layout and uses listLoadState.
//
// A read that is in flight draws a spinner, and one that failed says so with a
// Retry: neither is drawn as an EMPTY list, which would invite an Add over a list
// that is only unread. A failed refresh while rows are on screen leaves the rows.
// The failure is logged under the panel's tag.

import { useEffect, type ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { Loader2Icon, PlusIcon, XCircleIcon } from "lucide-react";

import { errorMessage } from "@main/services/errors";
import { Button, Separator } from "./ui";
import { logFailure } from "../lib/report-failure";

/** Did a list's read finish with an error and nothing to draw? */
export function listFailed(o: { loading: boolean; error: unknown; hasRows: boolean }): boolean {
  return !!o.error && !o.loading && !o.hasRows;
}

/** What a list draws instead of its rows while they cannot be drawn: a spinner while
 *  the read is in flight, the reason and a Retry when it failed, nothing otherwise.
 *  The error wins over the spinner only once the read has finished. */
export function listLoadState(o: { loading: boolean; error: unknown; hasRows: boolean; onRetry: () => void; noun: string }): ReactNode {
  if (listFailed(o)) {
    return (
      <div className="flex flex-col items-start gap-2 py-3">
        <span className="flex items-center gap-1.5 text-body text-red-10">
          <XCircleIcon className="size-4 shrink-0" />
          Couldn’t load {o.noun}.
        </span>
        <span className="text-caption1 text-gray-9">{errorMessage(o.error)}</span>
        <Button variant="filled" size="small" onClick={o.onRetry} className="mt-1">
          Retry
        </Button>
      </div>
    );
  }
  if (o.loading && !o.hasRows) {
    return (
      <div className="flex items-center justify-center py-6">
        <Loader2Icon className="size-5 text-gray-9 animate-spin" />
      </div>
    );
  }
  return null;
}

/** listLoadState's arguments (all but the noun) for a list that is a query: loading
 *  while a read is in flight, rows once ANY answer has landed, empty included, so a
 *  refresh that fails leaves what is on screen. A query that is switched off keeps the
 *  error it last had, so a caller whose query can be disabled hands this nothing while
 *  it is, and says what it says for "not set up". */
export function queryReadState(q: Pick<UseQueryResult<unknown>, "isFetching" | "error" | "data" | "refetch">) {
  return { loading: q.isFetching, error: q.error, hasRows: q.data !== undefined, onRetry: (): void => void q.refetch() };
}

/** What a list's read is doing, for a component that is handed the list. */
export type ListRead = ReturnType<typeof queryReadState>;

/** Puts a failed list read on /log, once per failure: `could not load {noun}`. */
export function useLogLoadFailure(tag: string, noun: string, error: unknown): void {
  useEffect(() => {
    if (error) logFailure(tag, `load ${noun}`, error);
  }, [tag, noun, error]);
}

/** The title-and-hint row above a list, with its one control on the right: the OSC
 *  feedback port, the wireless polling interval. */
export function ListSettingRow({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 pb-3 mb-1 border-b border-gray-a3">
      <div className="flex flex-col flex-1 min-w-0">
        <span className="text-body text-gray-12">{title}</span>
        <span className="text-caption1 text-gray-9">{hint}</span>
      </div>
      {children}
    </div>
  );
}

interface IntegrationRowListProps<T> {
  rows: readonly T[];
  rowKey: (row: T) => string;
  renderRow: (row: T) => ReactNode;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  /** What the list is of, for "Couldn’t load …". */
  noun: string;
  /** The [tag] a failed read is logged under. */
  logTag: string;
  empty: { title: string; hint: string };
  addLabel: string;
  onAdd: () => void;
}

/** Rows divided by a rule, an "Add" under them, and the loading, error and empty states. */
export function IntegrationRowList<T>(p: IntegrationRowListProps<T>) {
  useLogLoadFailure(p.logTag, p.noun, p.error);
  const gate = listLoadState({ ...p, hasRows: p.rows.length > 0 });
  if (gate) return gate;
  const add = (
    <Button variant="filled" size="small" onClick={p.onAdd} className={p.rows.length === 0 ? "mt-1" : "self-start"}>
      <PlusIcon className="size-3.5 text-gray-9" />
      {p.addLabel}
    </Button>
  );
  if (p.rows.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2 py-1">
        <span className="text-body text-gray-11">{p.empty.title}</span>
        <span className="text-caption1 text-gray-9">{p.empty.hint}</span>
        {add}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-0">
      {p.rows.map((row, idx) => (
        <div key={p.rowKey(row)}>
          {idx > 0 && <Separator className="my-4" />}
          {p.renderRow(row)}
        </div>
      ))}
      <Separator className="my-4" />
      {add}
    </div>
  );
}
