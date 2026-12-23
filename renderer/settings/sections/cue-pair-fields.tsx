import { encodeAliases, parseAliases } from "@main/services/cue-aliases";
import {
  APP_STATE_FAMILIES,
  APP_STATE_SOURCES,
  appStateFamilyRef,
  appStateRef,
  appStateSourceDef,
  isAppStateRef,
  parseAppStateRef,
} from "@main/services/app-state-sources";
import {
  implicitStateBinding,
  stateBindingOf,
  stateBindingParams,
  STATE_ANY_OTHER,
  STATE_OFF_DEFAULT,
  STATE_ON_DEFAULT,
} from "@main/services/cue-pairs";
import type { InferredStateSource } from "@main/services/companion-state-source";
import type { CueStateRow } from "@main/services/cue-states";
import type { Rule } from "@main/types/automation";
import {
  LEARN_MAX_ATTEMPTS,
  learnAgainParams,
  learningHint,
  parseCandidates,
  parseLearning,
} from "@main/services/companion-state-learn";
import { Trash2Icon } from "lucide-react";

import {
  Button,
  Input,
  NOT_OFFERED,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Status,
  Switch,
} from "../../components/ui";
import { Row } from "./param-fields";

/**
 * The names a cue used to answer to, each with a remove.
 *
 * Renders nothing when there are none, which is every cue nobody has renamed.
 * Removing one is an ordinary rule save — it goes through the same Save button
 * and the same server-side name check as any other edit — because a former name
 * is a live URL and dropping it is a decision, not a tidy-up.
 */
export function FormerNamesField({
  params,
  onChange,
}: {
  params: Record<string, string | number>;
  onChange: (aliases: string) => void;
}) {
  const names = parseAliases(params);
  if (names.length === 0) return null;
  return (
    <Row
      label="Former names"
      hint="Names this command still answers to, kept when its Companion button was relabelled. Remove one and that URL stops resolving — re-paste the Home Assistant config first."
    >
      <span className="flex flex-wrap gap-1" data-cue-former-list={names.join(",")}>
        {names.map((name) => (
          <span
            key={name}
            className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-caption1 text-fg-muted"
          >
            {name}
            <button
              type="button"
              aria-label={`Remove former name ${name}`}
              onClick={() => onChange(encodeAliases(names.filter((n) => n !== name)))}
            >
              <Trash2Icon className="size-3 text-fg-subtle" />
            </button>
          </span>
        ))}
      </span>
    </Row>
  );
}

/**
 * What a bound pair's device is actually doing, on the pair's row and in the
 * header of its dialog.
 *
 * Renders nothing at all for an unbound pair or a cue that is not half of one —
 * an "unknown" pill on every rule in the list would be noise nobody could act
 * on.
 */
export function CuePairState({ base, state }: { base: string; state: CueStateRow }) {
  // While settling, `commanded` is what the press asked for and is shown
  // instead of `state` — `state` may still be the pre-press reading for up to
  // eight seconds (see the settle window in main/services/cue-states.ts), and
  // it is never `unknown` because a press always commands `on` or `off`.
  const shown = state.settling ? state.commanded : state.state;
  const variant = shown === "on" ? "success" : shown === "off" ? "neutral" : "warning";
  const title = state.settling
    ? "Pressed just now; the device has not reported back yet"
    : state.reason
      ? `${state.variable}: ${state.reason}`
      : state.variable;
  return (
    <span
      className="flex min-w-0 items-center gap-1.5"
      // The pair, always, beside the word. `data-cue-state` alone is not enough
      // to see a pill that should not be there: a row that took its state off
      // the prototype chain rendered a dot with no word AND no state attribute,
      // so nothing could count it.
      data-cue-pair={base}
      data-cue-state={shown}
      // The reason on hover rather than on the row: it is a sentence, and the
      // row already carries the rule name and the summary. While settling it
      // is replaced with a note that the reading below it is stale.
      title={title}
    >
      <Status variant={variant}>{state.settling ? `${shown}…` : shown}</Status>
    </span>
  );
}

/**
 * The one switch over the `service.is-not-live` condition — see
 * service-guard.ts for what flipping it does to the condition list.
 *
 * Only for a cue: the condition, and the switch reading it, mean nothing on a
 * rule with any other trigger.
 */
export function ServiceGuardField({
  allowed,
  onChange,
}: {
  allowed: boolean;
  onChange: (allowed: boolean) => void;
}) {
  return (
    <Row
      label="Allowed during a service"
      hint='Off: refused while a service is live or about to start (the imported default). On: fires whenever it is called.'
    >
      <Switch
        checked={allowed}
        onCheckedChange={onChange}
        aria-label="Allowed during a service"
      />
    </Row>
  );
}

/**
 * The one switch over `homeAssistant` — see cue-pairs.ts for what it stores.
 *
 * The sentence beside it names the entity that exists, because "hidden" and
 * "shown" on their own do not say what appears where: a pair is ONE switch in
 * Home Assistant and in Apple Home, not two buttons.
 */
export function HomeVisibilityField({
  hidden,
  pairName,
  onChange,
}: {
  hidden: boolean;
  /** The words a switch for this pair is called, or null for a single cue. */
  pairName: string | null;
  onChange: (hidden: boolean) => void;
}) {
  const shownText =
    pairName === null
      ? "Shown as a button in Home Assistant and Apple Home."
      : `Shown. One switch, ${pairName}, in Home Assistant and Apple Home.`;
  return (
    <Row label="Home Assistant">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <Switch
            checked={!hidden}
            onCheckedChange={(v) => onChange(!v)}
            aria-label="Shown in Home Assistant"
          />
          <span className="min-w-0 text-caption1 text-fg-muted" data-cue-home={hidden ? "hidden" : "shown"}>
            {hidden ? "Hidden. Voice only." : shownText}
          </span>
        </span>
        <span className="text-caption2 text-fg-subtle">
          Turn off to keep this command voice-only. It disappears from Home Assistant within a few
          seconds; automations there that refer to it stop working.
        </span>
      </span>
    </Row>
  );
}

/**
 * The stored form of an app source, with the two values it reports.
 *
 * Written out rather than left blank: blank means "the defaults", and a source
 * whose values are not `on`/`off` would then be compared against the wrong two
 * strings with the field on screen looking right — the same trap the inferred
 * Companion source has.
 */
function appBindingFor(ref: string): { variable: string; onValue: string; offValue: string } | null {
  const def = appStateSourceDef(ref);
  return def ? { variable: ref, onValue: def.onValue, offValue: def.offValue } : null;
}

/**
 * The state-binding fields. A PAIR'S, not a half's — a binding on a cue with no
 * partner reads a variable nothing ever shows, so the fields are not offered
 * there at all rather than offered and ignored.
 *
 * The variable is a SELECT of what Companion has, with a text field as well
 * whenever the export could not be read — otherwise an unreachable Companion
 * would mean an existing binding could not even be seen, let alone cleared.
 */
export function CueStateFields({
  params,
  base,
  toggle,
  customVariables,
  inferred,
  onAction,
  appSources,
  pvpLayers,
  onChange,
}: {
  params: Record<string, string | number>;
  base: string;
  /** Both halves press the same Companion button. See isTogglePair. */
  toggle: boolean;
  customVariables: string[];
  /** Where this pair's own button says its device reports state, or null. */
  inferred: InferredStateSource | null;
  /** The ON half's action as it stands in the draft — what implies a binding. */
  onAction: Rule["action"];
  /** App state sources whose integration is set up, so there is something to read. */
  appSources: string[];
  /** Every layer ProVideoPlayer currently has, for the parameterised sources.
   *  Empty when PVP is not set up or has not been read yet. */
  pvpLayers: string[];
  onChange: (patch: Record<string, string>) => void;
}) {
  const binding = stateBindingOf(params);
  const variable = String(params.stateVariable ?? "");
  // What this pair's own action implies, when nothing is stored. The SAME
  // function the server binds with — a second copy of "a Record cue reads
  // app:reaper.recording" is how the editor and the switch come to disagree.
  const implicit = binding ? null : implicitStateBinding(onAction);
  /** What is being read, stored or implied. */
  const effective = binding?.variable ?? implicit?.variable ?? "";
  /** An app source needs no values: it reports exactly `on` and `off`. */
  const fromApp = isAppStateRef(effective);
  /** The source's own one-liner, or null when this is not an app source. */
  const appHint = appStateSourceDef(effective)?.hint ?? null;
  // What learning has found and how far it got. A pair whose connections the
  // verified table has no row for is probed by the reconcile and BOUND from
  // watching a press, so the field has something to say with nothing picked and
  // nothing inferred. See companion-state-learn.ts.
  const candidates = parseCandidates(params);
  const learning = parseLearning(params);
  const learnable = candidates.length > 0 || learning.stopped !== undefined;
  // A variable that is bound but no longer in Companion's export — renamed or
  // deleted — is still offered, so the select shows what the rule actually says.
  // The INFERRED one is offered too and labelled, because on a Companion with
  // no custom variables it is the only thing there is to pick.
  const options = [...new Set([...customVariables, ...(variable ? [variable] : [])])]
    .filter((name) => !isAppStateRef(name))
    .sort();
  // APP SOURCES FIRST. They are read from an integration this app is already
  // talking to, so there is nothing to build in Companion for them — and the
  // implied one has to be offered whatever the integration list says, or the
  // select would show a value that is not among its options.
  const appOffered = [...APP_STATE_SOURCES].flatMap(([id, def]) => {
    const ref = appStateRef(id);
    return appSources.includes(ref) || effective === ref ? [{ value: ref, text: def.label }] : [];
  });
  // THE PARAMETERISED SOURCES, one option per live layer per family. There is
  // no fixed list of them — `app:pvp.layer-hidden:<name>` is as many refs as
  // PVP has layers — so they are built from the layers PVP currently reports
  // rather than from the registry.
  //
  // A STORED ref whose layer is no longer live keeps an option of its own, for
  // the reason the Companion branch below keeps a renamed variable: a native
  // select cannot show a value with no option, so it would silently select
  // something else and the next save would write the substitute back. This is
  // the case a rename in PVP produces, and it is exactly when the operator needs
  // to see what the rule still says.
  const pvpOffered = [...APP_STATE_FAMILIES].flatMap(([family, def]) =>
    pvpLayers.map((name) => ({ value: appStateFamilyRef(family, name), text: def.label(name) })),
  );
  const effectiveFamily = parseAppStateRef(effective);
  if (effectiveFamily?.kind === "family" && !pvpOffered.some((o) => o.value === effective)) {
    pvpOffered.push({
      value: effective,
      text: `${effectiveFamily.def.label(effectiveFamily.param)} ${NOT_OFFERED}`,
    });
  }
  const offered = [
    ...appOffered,
    ...(inferred && !options.includes(inferred.variable)
      ? [{ value: inferred.variable, text: `${inferred.variable} (inferred)` }]
      : []),
    ...options.map((name) => ({
      value: name,
      text: name === inferred?.variable ? `${name} (inferred)` : name,
    })),
  ];

  /**
   * Write the whole binding, all three params, through the module that owns the
   * keys.
   *
   * The select used to patch `stateVariable` alone. Clearing it therefore left
   * `stateOnValue` and `stateOffValue` behind, so a pair unbound and later bound
   * to a different variable inherited the values typed for the old one — a
   * switch reporting on for a device that is off, with nothing on screen saying
   * where "POWER=ON" came from. The raw values are carried across rather than
   * `binding`'s: `binding` resolves a blank to the default, and writing "on"
   * and "off" out explicitly would turn a field the operator left alone into
   * one they had filled in.
   */
  const bindingFor = (v: string) => {
    if (!v) return null;
    // Picking the INFERRED variable brings its two values with it. A kasa
    // plug's `power_state` holds `On`, not `on`, and the comparison is
    // case-sensitive — chosen without them the pair reads unknown
    // forever, with the field on screen looking right.
    if (v === inferred?.variable) return inferred;
    // An APP source reports exactly two values and this app knows
    // which — written out, so the pair is not left comparing against
    // whatever was typed for the variable it used to read.
    return (
      appBindingFor(v) ?? {
        variable: v,
        onValue: String(params.stateOnValue ?? ""),
        offValue: String(params.stateOffValue ?? ""),
      }
    );
  };
  const setVariable = (next: string) => onChange(stateBindingParams(bindingFor(next.trim())));
  return (
    <>
      <Row
        label="State variable"
        hint={
          // An APP SOURCE first: there is nothing to set up for it, and the
          // Companion wording below would send an operator to build a custom
          // variable this pair will never read.
          //
          // Then the toggle case, which is the one where blank is not merely
          // "optimistic": the two halves press the same key, so an optimistic
          // switch reports the opposite of the truth every other press. Said on
          // the field, where the operator can fix it.
          appHint ??
          (inferred && !binding
            ? `This pair's button drives a device that reports its own state — ${inferred.variable}. Pick it and nothing has to be built in Companion.`
            : toggle && !binding
              ? "Both halves press the same button. Without a state variable, Home Assistant cannot know which way it went."
              : `A Companion custom variable your ON/OFF buttons set, or a module's own variable as <connection label>:<name>. The generated Home Assistant switch for "${base}" then reports what the device is doing instead of what it was asked to do. Blank leaves it optimistic.`)
        }
      >
        {offered.length + pvpOffered.length > 0 ? (
          // `effective`, not `variable`: an IMPLIED binding is shown as selected
          // even though nothing is stored, because it is what the switch really
          // reads. Choosing anything else — including "No state" — stores that
          // and the implication stops applying.
          <Select value={effective} onValueChange={setVariable}>
            <SelectTrigger className="w-full" aria-label="State variable">
              <SelectValue placeholder="No state" />
            </SelectTrigger>
            <SelectContent>
              {/* NOT offered while a binding is implied: there is nothing to
                  clear, so a "No state" that re-rendered as the app source
                  would be a control that visibly does nothing. */}
              {!implicit && <SelectItem value="">No state</SelectItem>}
              {offered.map((o) => (
                <SelectItem key={o.value} value={o.value}>{o.text}</SelectItem>
              ))}
              {/* GROUPED, unlike everything above: there is one pair of these
                  per PVP layer, so on a workspace with eight layers they are
                  sixteen of the list's options and would otherwise bury the
                  handful of fixed sources and the Companion variables. */}
              {pvpOffered.length > 0 && (
                <SelectGroup>
                  <SelectLabel>ProVideoPlayer layers</SelectLabel>
                  {pvpOffered.map((o) => (
                    <SelectItem key={o.value} value={o.value}>{o.text}</SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        ) : (
          // Companion could not be read and nothing is bound: a text field, so
          // the binding can still be typed. Letters, digits, _, - and . are
          // refused by the server otherwise, with the reason.
          <Input
            value={variable}
            onChange={(e) => setVariable(e.target.value)}
            placeholder="projectors_state"
            aria-label="State variable"
            className="h-7 text-footnote"
          />
        )}
      </Row>
      {/* LEARNING, as a VISIBLE line rather than a hover hint. Nothing in the
          verified table covers what this pair drives, so its state source is
          being learned from what moves when it is pressed — and a blank State
          variable with no explanation beside it reads as "this pair cannot
          report its state", which is the opposite of what is about to happen.
          A tooltip nobody hovers is not an explanation. */}
      {learnable && (
        <Row
          label="Learning"
          hint="Forget what was learned about this pair and probe its connections again on the next hourly pass. The binding above is left alone."
        >
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-caption1 text-fg-subtle">
              {learning.stopped === "gave-up"
                ? `Learning gave up after ${LEARN_MAX_ATTEMPTS} presses — nothing this pair drives moved in both directions. Pick a variable, or start again.`
                : learning.stopped === "bound"
                  ? "Learned from watching this pair being pressed."
                  : learningHint(candidates)}
            </span>
            {/* CLEARING A BINDING deliberately does NOT restart learning — an
                operator who unbound a pair on purpose would otherwise have it
                re-probed and re-bound within the hour — so this is the one
                control that starts it over. */}
            <Button
              type="button"
              variant="transparent"
              className="h-7 shrink-0 text-footnote"
              onClick={() => onChange(learnAgainParams())}
            >
              Learn again
            </Button>
          </span>
        </Row>
      )}
      {/* An app source reports exactly two values, which this app writes itself,
          so there is nothing here for an operator to set. Hidden rather than
          disabled: two fields that cannot change anything are two settings that
          read as ignored. */}
      {binding && !fromApp && (
        <>
          <Row label="Value meaning on" hint={`What the variable holds when it is on. Blank means "${STATE_ON_DEFAULT}".`}>
            <Input
              value={String(params.stateOnValue ?? "")}
              onChange={(e) => onChange({ stateOnValue: e.target.value })}
              placeholder={STATE_ON_DEFAULT}
              aria-label="Value meaning on"
              className="h-7 text-footnote"
            />
          </Row>
          {/* The `*` sentinel is named on the OFF field only, because that is
              the only field it is legal on — the server refuses it as the on
              value. A status variable with several answers (a recorder's
              transport, say) is bound by spelling out the on value and leaving
              the rest to `*`. */}
          <Row
            label="Value meaning off"
            hint={
              `What the variable holds when it is off. Blank means "${STATE_OFF_DEFAULT}"; ` +
              `"${STATE_ANY_OTHER}" means anything else — any value that is not the on value.`
            }
          >
            <Input
              value={String(params.stateOffValue ?? "")}
              onChange={(e) => onChange({ stateOffValue: e.target.value })}
              placeholder={STATE_OFF_DEFAULT}
              aria-label="Value meaning off"
              className="h-7 text-footnote"
            />
          </Row>
        </>
      )}
    </>
  );
}
