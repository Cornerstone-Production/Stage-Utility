import * as React from "react";
import { SearchIcon } from "lucide-react";
import { cn } from "../../lib/cn";

/** `md` is a page-level search (36px); `sm` is one inside a pane or picker (32px). */
const SIZES = {
  md: { icon: "left-3 size-4", input: "h-9 pl-9 pr-3 placeholder:text-gray-a8 transition-colors" },
  sm: { icon: "left-2.5 size-3.5", input: "h-8 pl-8 pr-2.5 placeholder:text-fg-subtle" },
} as const;

export interface SearchFieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "size" | "value"> {
  value: string;
  onChange: (value: string) => void;
  size?: keyof typeof SIZES;
  /** Classes for the wrapper, not the input. */
  className?: string;
}

/** A text input with a magnifier inside its left edge. Everything else passes through to the input. */
export const SearchField = React.forwardRef<HTMLInputElement, SearchFieldProps>(
  ({ value, onChange, size = "sm", className, type = "text", ...rest }, ref) => (
    <span className={cn("relative block", className)}>
      <SearchIcon className={cn("pointer-events-none absolute top-1/2 -translate-y-1/2 text-fg-subtle", SIZES[size].icon)} aria-hidden="true" />
      <input
        {...rest}
        ref={ref}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={cn(
          "w-full rounded-md border border-line-strong bg-field text-footnote text-fg",
          "focus:outline-none focus:border-focus focus:ring-1 focus:ring-focus",
          SIZES[size].input,
        )}
      />
    </span>
  ),
);
SearchField.displayName = "SearchField";
