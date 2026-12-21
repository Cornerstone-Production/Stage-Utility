import { useEffect, useState, type ChangeEvent } from "react";

import { invoke } from "../lib/api";
import {
  InfoHint,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  toast,
} from "../components/ui";
import { useResyncOn } from "../lib/use-resync-on";
import { usePlanItems } from "./use-plan-items";
import { useStageState } from "./use-stage-state";
import { errorMessage } from "@main/services/errors";
import { logReadFailure } from "../lib/client-log";
import { logFailure } from "../lib/report-failure";

/**
 * Which items in THIS plan start each phase of the timer.
 *
 * Bound per plan rather than by name because the two ends differ: the testimonies
 * happen during an item called the same thing every week, which the keyword in
 * Settings already catches, but the baptisms happen during whichever songs are on
 * that week — no rule can find those, so they are picked.
 *
 * Only worth opening on a baptism weekend; an ordinary plan is left unbound and the
 * timer stays manual.
 */
export function BaptismTriggersPanel() {
  const plan = usePlanItems();
  const auto = useStageState().state?.baptismAutoStart ?? null;
  const [testimonyItemId, setTestimony] = useState<string>("");
  const [baptismItemId, setBaptism] = useState<string>("");
  const [loaded, setLoaded] = useState(false);
  // True only once THIS plan's saved bindings have been read. A pick posts both
  // bindings, so before then (or after a failed read) it would write "none" over
  // the one the operator had saved and not yet seen.
  const [bound, setBound] = useState(false);
  // Typing stays local until blur, so a save round-trip cannot fight the cursor.
  // Adjusted during render rather than in an effect — the documented way to reset
  // state when a prop changes.
  const stored = auto?.testimonyKeyword ?? "";
  const [keywordDraft, setKeywordDraft] = useState(stored);
  const [lastStored, setLastStored] = useState(stored);
  if (stored !== lastStored) {
    setLastStored(stored);
    setKeywordDraft(stored);
  }

  async function saveAuto(partial: { enabled?: boolean; testimonyKeyword?: string }) {
    try {
      await invoke("settings:setBaptismAutoStart", partial);
    } catch (err) {
      toast.error(`Couldn't save: ${errorMessage(err)}`);
      logFailure("baptism", "save the auto-start setting", err);
    }
  }

  const planId = plan?.planId ?? null;

  // The picks belong to one plan. Without this a new plan shows the old one's until
  // its read answers (for good if that read fails), and a pick on it posts the old
  // plan's other binding onto the new one.
  useResyncOn([planId], () => {
    setTestimony("");
    setBaptism("");
    setLoaded(false);
    setBound(false);
  });

  useEffect(() => {
    if (!planId) return;
    let cancelled = false;
    invoke<{ testimonyItemId?: string | null; baptismItemId?: string | null }>("baptism:getTriggers", { planId })
      .then((t) => {
        if (cancelled) return;
        setTestimony(t?.testimonyItemId ?? "");
        setBaptism(t?.baptismItemId ?? "");
        setBound(true);
        setLoaded(true);
      })
      // Render the panel either way, but say so — swallowing this is what let the
      // triggers read as "none set" for months while the channel was unwired.
      .catch((err) => {
        if (cancelled) return;
        toast.error("Couldn't load the saved triggers");
        logReadFailure("baptism", "the saved triggers", err);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [planId]);

  async function save(next: { testimonyItemId: string; baptismItemId: string }) {
    if (!planId) return;
    try {
      await invoke("baptism:setTriggers", {
        planId,
        testimonyItemId: next.testimonyItemId || null,
        baptismItemId: next.baptismItemId || null,
      });
    } catch (err) {
      toast.error(`Couldn't save: ${errorMessage(err)}`);
      logFailure("baptism", "save the triggers", err);
    }
  }

  if (!planId || !plan?.items?.length) return null;

  // Headers are section markers, not things that go live on their own.
  const options = plan.items.filter((i) => i.itemType !== "header");

  // What will actually happen this week. Both triggers gate themselves — the keyword
  // only matches an item that exists, and a plan nobody bound has no bindings — so
  // the setting can be left on all year and simply does nothing on an ordinary
  // weekend. This says which of those is the case, rather than leaving it to be
  // inferred from an empty panel.
  const keyword = auto?.enabled ? auto.testimonyKeyword.trim().toLowerCase() : "";
  const keywordMatch = keyword ? options.find((i) => (i.title ?? "").toLowerCase().includes(keyword)) : undefined;
  const testimonyItem = options.find((i) => i.id === testimonyItemId) ?? keywordMatch;
  const baptismItem = options.find((i) => i.id === baptismItemId);
  const armed = !!testimonyItem;

  const picker = (value: string, onPick: (v: string) => void, label: string) => (
    <Select
      value={value}
      disabled={!bound}
      onValueChange={(v: string) => {
        if (!bound) return;
        const id = v === "__none__" ? "" : v;
        onPick(id);
        void save({
          testimonyItemId: label === "testimony" ? id : testimonyItemId,
          baptismItemId: label === "baptism" ? id : baptismItemId,
        });
      }}
    >
      <SelectTrigger className="w-full sm:w-64">
        <SelectValue placeholder="Not set" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="__none__">Not set</SelectItem>
        {options.map((i) => (
          <SelectItem key={i.id} value={i.id}>
            {i.title}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-gray-5 bg-gray-2 p-4">
      <div className="flex items-center gap-1.5">
        <span className="text-caption1 font-medium text-gray-11">Start from this plan</span>
        <InfoHint className="shrink-0">
          Starts the baptism timer off the plan, so the producer is not advancing Planning
          Center and starting a timer at the same moment. The two ends are set differently
          because they behave differently: the testimonies happen during an item named the
          same thing every week, so a keyword finds it on any plan; the baptisms happen
          during whichever songs are on that week, so that end is pinned per plan here.
          Auto-start only moves forward — idle to testimonies to baptisms — and never
          interrupts a phase already running.
        </InfoHint>
      </div>
      <span className="text-caption2 text-gray-9">
        {armed ? (
          <>
            This plan will start the testimonies at{" "}
            <span className="text-gray-12">&ldquo;{testimonyItem?.title}&rdquo;</span>
            {testimonyItemId ? "" : " (found by the keyword below)"}, and{" "}
            {baptismItem ? (
              <>
                switch to the baptisms at{" "}
                <span className="text-gray-12">&ldquo;{baptismItem.title}&rdquo;</span>.
              </>
            ) : (
              <>the switch to the baptisms is still by hand.</>
            )}
          </>
        ) : (
          <>
            Nothing on this plan starts the timer, so it runs by hand — which is what an ordinary
            weekend wants. Pick the items below on a baptism week.
          </>
        )}
      </span>
      <div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center">
        <span className="w-32 shrink-0 text-caption1 text-gray-11">Testimony keyword</span>
        <div className="flex flex-1 items-center gap-2">
          <Input
            value={keywordDraft}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setKeywordDraft(e.target.value)}
            onBlur={() => void saveAuto({ testimonyKeyword: keywordDraft })}
            placeholder="baptism stories"
            className="w-full sm:w-52"
            aria-label="Testimony item keyword"
            disabled={!auto?.enabled}
          />
          <Switch
            checked={auto?.enabled ?? false}
            onCheckedChange={(v: boolean) => void saveAuto({ enabled: v })}
            aria-label="Start testimonies from a matching plan item"
          />
        </div>
      </div>
      <span className="text-caption2 text-gray-9">
        Matches any plan whose item title contains this. Leave it on all year — an ordinary
        weekend has no matching item, so nothing fires.
      </span>

      <div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center">
        <span className="w-32 shrink-0 text-caption1 text-gray-11">Testimonies</span>
        {picker(testimonyItemId, setTestimony, "testimony")}
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <span className="w-32 shrink-0 text-caption1 text-gray-11">Baptisms</span>
        {picker(baptismItemId, setBaptism, "baptism")}
      </div>
      {loaded && !baptismItemId && testimonyItemId && (
        <span className="text-caption2 text-amber-11">
          Testimonies will start themselves, but the switch to baptisms is still manual — pick the
          item the baptisms happen during, usually the first song after the prayer.
        </span>
      )}
    </div>
  );
}
