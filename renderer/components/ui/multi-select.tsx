import { Popover as PopoverPrimitive } from "radix-ui";
// A popover rather than a native control, unlike Select. HTML has no native
// multi-select DROPDOWN: adding `multiple` to a <select> turns it into an inline
// scrolling list box, not an OS popup, so there is nothing native to opt into. The
// position picker is custom for the same reason (it also needs a search field).
// Styling therefore follows that picker — a bare tick, not a filled checkbox.
import { useId } from "react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { cn } from "../../lib/cn";

export interface MultiSelectOption {
  value: string;
  label: string;
}

/** A compact multi-select: a Select-styled trigger that summarizes the chosen
 *  items and opens a popover of checkable rows. Keeps the list hidden until wanted
 *  (unlike an always-expanded toggle grid) and stays open while you check items. */
export function MultiSelect({
  label,
  options,
  selected,
  onChange,
  placeholder = "Select…",
  summary,
  className,
  disabled,
  allowAll = true,
}: {
  /**
   * What this picker is FOR. Required, and the type checker is the enforcement:
   * a Field names its one form control after its FieldLabel (see field.tsx), but
   * leaves a button alone and this trigger is a button, so nothing else associates
   * a caption with it, and its only text is a SUMMARY that changes with the
   * selection. Two of these sat side by side reading "None, button" and "None,
   * button", which names neither and tells them apart not at all.
   *
   * Use the control's own visible caption, so speaking what is on screen reaches
   * the thing on screen.
   */
  label: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  /** Override the collapsed-trigger text (else "N selected" / a joined preview). */
  summary?: string;
  className?: string;
  disabled?: boolean;
  /** Offer the "All" link. Off where ticking everything is not a meaningful
   *  choice, as when one option stands for everything and excludes the rest. */
  allowAll?: boolean;
}) {
  // One prefix per instance — these fields come in pairs on the same page, and
  // two triggers sharing an id would name each other.
  const ids = useId();
  const selectedSet = new Set(selected);
  const chosen = options.filter((o) => selectedSet.has(o.value));
  const triggerText =
    summary ??
    (chosen.length === 0
      ? placeholder
      : chosen.length === options.length
        ? `All (${chosen.length})`
        : chosen.length <= 2
          ? chosen.map((o) => o.label).join(", ")
          : `${chosen.length} selected`);

  function toggle(value: string) {
    onChange(selectedSet.has(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  }

  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger
        disabled={disabled}
        // THE NAME IS THE CAPTION AND THEN THE SUMMARY, joined by
        // aria-labelledby rather than written into an aria-label.
        //
        // aria-label would REPLACE the name computed from the content, costing
        // the summary: "Note categories, button", with no word about what is
        // chosen. Putting the caption in a clipped span and letting the content
        // name the button keeps both, but the accessible-name algorithm
        // concatenates sibling content with NO separator — it read back
        // "Note categoriesNone". aria-labelledby is the one join the spec
        // defines as space-separated, so this is "Note categories None"
        // wherever it is computed.
        aria-labelledby={`${ids}-label ${ids}-value`}
        className={cn(
          "flex h-7 items-center justify-between gap-1 rounded-md border border-line-strong bg-field",
          "px-2.5 py-1 text-footnote text-fg whitespace-nowrap",
          "focus:outline-none focus:border-focus focus:ring-1 focus:ring-focus",
          "disabled:cursor-not-allowed disabled:opacity-50 data-[state=open]:border-focus",
          className,
        )}
      >
        {/* The caption, clipped rather than removed — display:none would take it
            out of the accessibility tree too. Same utility the context bar's
            live badge uses. */}
        <span id={`${ids}-label`} className="sr-only">{label}</span>
        <span id={`${ids}-value`} className={cn("truncate", chosen.length === 0 && "text-gray-a8")}>
          {triggerText}
        </span>
        <ChevronDownIcon className="size-3.5 text-gray-9 shrink-0" />
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          // Named too: the list is portalled out of the page, so once focus is
          // in it there is nothing around it to say which picker it belongs to.
          aria-label={label}
          className={cn(
            "z-50 w-[var(--radix-popover-trigger-width)] min-w-52 overflow-hidden rounded-md border border-line-strong bg-popover backdrop-blur-xl shadow-md",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b border-line px-2.5 py-1.5">
            <span className="text-caption2 text-gray-9">{chosen.length} of {options.length}</span>
            <div className="flex items-center gap-3 text-caption2">
              {allowAll && (
                <button type="button" className="text-accent hover:text-accent-hover" onClick={() => onChange(options.map((o) => o.value))}>All</button>
              )}
              <button type="button" className="text-gray-10 hover:text-gray-12" onClick={() => onChange([])}>None</button>
            </div>
          </div>
          <div className="flex flex-col gap-0.5 p-1 max-h-[min(20rem,var(--radix-popover-content-available-height))] overflow-y-auto">
            {options.map((o) => {
              const on = selectedSet.has(o.value);
              return (
                <button
                  key={o.value}
                  type="button"
                  // Which rows are chosen is otherwise only a tick's opacity.
                  aria-pressed={on}
                  onClick={() => toggle(o.value)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-footnote text-fg outline-none",
                    // focus-VISIBLE, not focus: a clicked button keeps focus, so
                    // `focus:` left the row lit after it had been unticked — the
                    // highlight said "selected" about something that no longer was.
                    "hover:bg-fill focus-visible:bg-fill",
                    on && "bg-fill",
                  )}
                >
                  {/* A bare tick, not a filled checkbox — matching the position picker,
                      which is the app's other multi-select. A column of solid blue
                      squares reads much heavier than the list it is describing. The icon
                      always occupies its space so labels stay aligned. */}
                  <CheckIcon
                    className={cn("size-3.5 shrink-0", on ? "opacity-100 text-accent" : "opacity-0")}
                    strokeWidth={3}
                  />
                  <span className="truncate">{o.label}</span>
                </button>
              );
            })}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
