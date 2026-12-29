// parts.tsx: the small pieces the Resi page's cards share.

import type { ReactNode } from "react";
import { CircleAlertIcon } from "lucide-react";

import { cn } from "../../lib/cn";
import type { Tone } from "./resi-text";

export const CARD = "min-w-0 rounded-[.875rem] border border-line bg-surface p-4 shadow-(--su-shadow-1)";

export const TONE_TEXT: Record<Tone, string> = {
  live: "text-green-11 [.dark_&]:text-live-11",
  quiet: "text-fg-muted",
  warn: "text-warn-11",
  fault: "text-danger-11",
};

/** Text with its numbers in the instrument face. */
export function Num({ children }: { children: string }) {
  return children.split(/(\d[\d.,:]*\d|\d)/).map((part, i) => (i % 2 ? <span key={i} className="font-mono tabular-nums">{part}</span> : part));
}

export function Pill({ tone, children, role }: { tone: Tone; children: ReactNode; role?: "status" }) {
  return (
    <span role={role} className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-line bg-surface [.dark_&]:bg-fill px-2 py-[3px] text-caption1 font-semibold", TONE_TEXT[tone])}>
      <i aria-hidden="true" className="size-[7px] shrink-0 rounded-full bg-current" />
      {children}
    </span>
  );
}

export function AlertLine({ tone, children }: { tone: "warn" | "fault"; children: ReactNode }) {
  return (
    <p className={cn("flex items-center gap-2 text-[14px] leading-5 [overflow-wrap:anywhere]", TONE_TEXT[tone])}>
      <CircleAlertIcon aria-hidden="true" className="size-[18px] shrink-0" />
      <span>{children}</span>
    </p>
  );
}
