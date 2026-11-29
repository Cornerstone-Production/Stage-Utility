// integration-row-list.tsx — the shell the integration panels that hold a list of
// targets draw: OSC targets, RossTalk targets and wireless connections.
//
// Three things were written out three times: the loading spinner, the error with a
// Retry, and the "Add" row under a divided list. Two panels had also drifted: a
// failed read was drawn as an EMPTY list on OSC and RossTalk, which invites an Add
// over a list that is only unread, while wireless said it could not load. A read
// that is still in flight was drawn as empty on RossTalk too.
//
// What stays in each panel: the row, its fields and its handlers, the header field
// above the list, and the wording of its empty state.

import type { ReactNode } from "react";
import { Loader2Icon, PlusIcon, XCircleIcon } from "lucide-react";

import { errorMessage } from "@main/services/errors";
import { Button, Separator } from "./ui";

/** What a list draws instead of its rows while they cannot be drawn: a spinner while
 *  the read is in flight, the reason and a Retry when it failed, nothing otherwise.
 *  The error wins over the spinner only once the read has finished. */
export function listLoadState(o: { loading: boolean; error: unknown; onRetry: () => void; noun: string }): ReactNode {
  if (o.error && !o.loading) {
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
  if (o.loading) {
    return (
      <div className="flex items-center justify-center py-6">
        <Loader2Icon className="size-5 text-gray-9 animate-spin" />
      </div>
    );
  }
  return null;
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
  empty: { title: string; hint: string };
  addLabel: string;
  onAdd: () => void;
}

/** Rows divided by a rule, an "Add" under them, and the loading, error and empty states. */
export function IntegrationRowList<T>(p: IntegrationRowListProps<T>) {
  const gate = listLoadState(p);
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
