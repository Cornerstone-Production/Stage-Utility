// Creating a view: name, kind, and - for a custom view - a starting template.
//
// Extracted from ViewsSection so it has ONE implementation. It is reached from
// two places that both want the same three questions: the view picker on a
// screen card ("New view..."), and the Views-not-on-a-screen section. A second
// copy of this form is how the two would drift, and the template step is the
// part that would quietly go missing - it is the only way to get the Dashboard
// and Confidence Monitor starting layouts.

import { useState, type ChangeEvent, type ReactNode } from "react";

import { Dialog, Input, Radio, RadioGroup, Select, SelectTrigger, SelectContent, SelectItem, SelectValue } from "../../components/ui";
import { cn } from "../../lib/cn";
import { startingLayout, type StartFrom } from "../../editor/layout-templates";
import { KIND_LABELS, KIND_ORDER } from "./view-kinds";
import type { SectionHandlers } from "../types";
import type { ViewSurface } from "@main/types/views";

/** What a custom view is FOR, in the operator's words rather than the schema's.
 *  Data rather than two hand-written blocks: they had drifted to differing
 *  markup for the same control. */
const SURFACE_CHOICES: { value: ViewSurface; title: string; hint: string }[] = [
  {
    value: "display",
    title: "A wall view anyone can see",
    hint: "Read-only. Controls never fire, whatever you put on it.",
  },
  {
    value: "console",
    title: "A control surface you operate",
    hint: "Buttons work. Opens in the app, or pinned to a control surface.",
  },
];

export function NewViewDialog({
  handlers,
  trigger,
  open,
  onOpenChange,
  onCreated,
  fixedSurface,
}: {
  handlers: SectionHandlers;
  trigger: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Called with the new view's id, so a caller can assign or open it. */
  onCreated?: (id: string, name: string, kind: ViewKind) => void;
  /**
   * What the view is FOR, already decided by the caller: a screen's panel asks
   * for "a new control surface" or "a new wall view", and offering the choice
   * again would let a control surface be given a view it cannot show. This
   * dialog makes a control surface as a custom layout, so "console" fixes the
   * kind as well.
   */
  fixedSurface?: ViewSurface;
}) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ViewKind>("slots");
  const [startFrom, setStartFrom] = useState<StartFrom>("blank");
  /** A view made by a Create whose starting layout then failed to save, and the form it was made from. */
  const [made, setMade] = useState<{ id: string; form: string } | null>(null);
  const [chosenSurface, setSurface] = useState<ViewSurface>("display");
  const surface = fixedSurface ?? chosenSurface;
  // This dialog makes a console only as a custom layout, the kind with a layout to
  // put controls on. A calendar can be a console too (its month chevrons), but it
  // is made one afterwards, from "Make it a control surface" on its card's menu.
  const effectiveKind: ViewKind = fixedSurface === "console" ? "custom" : kind;

  return (
    <Dialog
      trigger={trigger}
      open={open}
      onOpenChange={onOpenChange}
      title="New view"
      description="Pick what this view shows. You can change the type later."
      confirmLabel="Create"
      onConfirm={async () => {
        // A new view is a console only as a custom layout, whatever else can be one
        // (see effectiveKind): any other kind is created as a wall view.
        const viewName = name.trim();
        const viewSurface = effectiveKind === "custom" ? surface : "display";
        const layout = effectiveKind === "custom" ? startingLayout(startFrom) : null;
        // Made, but not yet with the layout asked for: Create again on the same form retries the layout on that view
        // rather than making another. A changed form is a different view.
        const form = JSON.stringify([viewName, effectiveKind, viewSurface, startFrom]);
        // Each handler has told the operator about its own failure. The dialog stays open on either, holding the form.
        const id = made?.form === form ? made.id : await handlers.handleAddView(viewName, effectiveKind, viewSurface);
        if (!id) return false;
        if (layout) {
          setMade({ id, form });
          try {
            await handlers.handleSetViewLayout(id, layout);
          } catch {
            return false;
          }
        }
        setMade(null);
        setName("");
        setKind("slots");
        setStartFrom("blank");
        setSurface("display");
        onCreated?.(id, viewName, effectiveKind);
        return true;
      }}
    >
      <div className="flex flex-col gap-3">
        <Input
          value={name}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
          placeholder="View name (e.g. Main Mic Slots)"
          className="text-fg"
          autoFocus
        />
        {fixedSurface !== "console" && (
          <Select value={kind} onValueChange={(v: string) => setKind(v as ViewKind)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KIND_ORDER.map((k) => (
                <SelectItem key={k} value={k}>
                  {KIND_LABELS[k]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {/* What it is FOR, in the operator's words rather than the schema's.
            Offered only for a custom layout, the one kind this dialog makes a
            console of. A calendar becomes one later, from its card's menu. */}
        {effectiveKind === "custom" && !fixedSurface && (
          <fieldset className="flex flex-col gap-1.5 border-0 p-0 m-0">
            <legend className="text-caption2 text-fg-subtle p-0">What is it for</legend>
            {/* A themed RadioGroup, not bare `input type="radio"`. Those drew the
                operating system's control — its own blue, ignoring the theme —
                and in dark mode did not read as enabled at all. */}
            <RadioGroup
              value={surface}
              onValueChange={(v: string) => setSurface(v as ViewSurface)}
              className="flex flex-col gap-1.5"
            >
              {SURFACE_CHOICES.map((c) => (
                <label
                  key={c.value}
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 transition-colors",
                    surface === c.value ? "border-accent bg-fill" : "border-line hover:bg-fill",
                  )}
                >
                  <Radio value={c.value} className="mt-0.5" aria-label={c.title} />
                  <span className="min-w-0">
                    <span className="block text-footnote font-medium text-fg">{c.title}</span>
                    <span className="block text-caption2 text-fg-subtle">{c.hint}</span>
                  </span>
                </label>
              ))}
            </RadioGroup>
          </fieldset>
        )}
        {effectiveKind === "custom" && (
          <label className="flex flex-col gap-1.5">
            <span className="text-caption2 text-fg-subtle">Start from</span>
            <Select value={startFrom} onValueChange={(v: string) => setStartFrom(v as StartFrom)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="blank">Blank canvas</SelectItem>
                <SelectItem value="dashboard">Dashboard template</SelectItem>
                <SelectItem value="confidence">Confidence Monitor template</SelectItem>
                <SelectItem value="ultritouch-2">Ultritouch-2 strip</SelectItem>
                <SelectItem value="ultritouch-2-hr">Ultritouch-2-HR strip</SelectItem>
                <SelectItem value="ultritouch-4">Ultritouch-4 strip</SelectItem>
              </SelectContent>
            </Select>
          </label>
        )}
      </div>
    </Dialog>
  );
}

