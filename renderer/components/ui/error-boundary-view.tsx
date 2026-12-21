import { Component, useEffect, type ReactNode, type ErrorInfo } from "react";
import { AlertCircleIcon } from "lucide-react";

import { errorMessage } from "@main/services/errors";
import { logToServer } from "../../lib/client-log";

// ── Shared UI ──────────────────────────────────────────────────────────────────

function ErrorDisplay({ error, reset }: { error: unknown; reset?: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center h-full gap-4 p-8 text-center">
      <AlertCircleIcon className="size-8 text-red-10" />
      <p className="text-body font-semibold text-fg">Something went wrong</p>
      <p className="text-footnote text-gray-9 max-w-md">{errorMessage(error)}</p>
      {reset && (
        <button
          onClick={reset}
          className="mt-2 rounded-md px-3 py-1.5 text-footnote bg-fill hover:bg-fill-hover text-fg transition-colors"
        >
          Try again
        </button>
      )}
    </div>
  );
}

// ── Functional component — satisfies TanStack Router's ErrorRouteComponent ────
//
// Used as:  errorComponent={ErrorBoundaryView}
// TanStack Router catches the error and passes { error, reset } as props.
// `error` is whatever the route threw, not necessarily an Error: a loader can
// reject with a string.

export function ErrorBoundaryView({ error, reset }: { error: unknown; reset: () => void }) {
  useEffect(() => {
    logToServer("ui", `a page crashed: ${errorMessage(error)}`);
  }, [error]);
  return <ErrorDisplay error={error} reset={reset} />;
}

// ── Class-based boundary — wraps subtrees to catch render errors ───────────────
//
// Use as:  <ErrorBoundary> <Child /> </ErrorBoundary>
// `resetKey`: a caught error is cleared when it changes (new data to draw), without
// remounting the children the way a `key` would on every change.

interface ErrorBoundaryProps {
  children?: ReactNode;
  fallback?: ReactNode;
  resetKey?: unknown;
  /** The /log tag its crash line carries; "ui" unless a widget wants its own filter. */
  tag?: string;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", error, info);
    // The message and the component NAMES only: the stack's file positions would
    // spend the server's 300 characters, and props and state, which can hold an
    // operator's data, are not in it at all.
    const names = Array.from((info.componentStack ?? "").matchAll(/^\s*at (\S+)/gm), (m) => m[1]).slice(0, 6);
    logToServer(this.props.tag ?? "ui", `a screen crashed: ${errorMessage(error)}${names.length ? ` | in ${names.join(" < ")}` : ""}`);
  }

  componentDidUpdate(prev: ErrorBoundaryProps) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    if (this.state.error) {
      return (
        this.props.fallback ?? (
          <ErrorDisplay
            error={this.state.error}
            reset={() => this.setState({ error: null })}
          />
        )
      );
    }
    return this.props.children ?? null;
  }
}
