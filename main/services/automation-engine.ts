// automation-engine.ts — subscribes to the broadcast bus and runs the rules.
//
// The bus carries state SNAPSHOTS, so the engine keeps the previous snapshot per
// channel and asks each trigger's pure didFire whether an EDGE occurred.
//
// The most important line in this file is the seeding guard in handleBroadcast:
// the first snapshot on a channel is stored and never evaluated. Without it a
// restart mid-service would read the first snapshot as a transition and fire every
// rule at once, unattended.

import { errorMessage } from "./errors.js";
import { randomUUID } from "node:crypto";
import { scrub, scrubCause } from "./scrub.js";
import { secretsMatch } from "./secret-compare.js";

import type { AutomationSettings, ConditionCtx, OwnedBy, Rule } from "../types/automation.js";
import type { PcoLiveDTO } from "../types/stage.js";
import { addBroadcastListener, addChannelDemandSource, broadcast, subscriptionsChanged } from "./broadcaster.js";
import { runAction } from "./action-invoke.js";
import { missingSentence, readFingerprint } from "./companion-fingerprint.js";
import { AUTOMATION_CONDITIONS, firstFailingCondition, serviceQuietness } from "./automation-conditions.js";
import { sampleArchive } from "./archive/sample-archive.js";
import { automationLog } from "./automation-log.js";
import { automationStore } from "./automation-store.js";
import type { StoreReadError } from "./data-store.js";
import { onceStore, oncePairs } from "./automation-once-store.js";
import { integrationManager } from "./integration-manager.js";
import { signalSetBy, signalStore } from "./signal-store.js";
import { obsService } from "./obs-service.js";
import { resiService } from "./resi-service.js";
import { youtubeService } from "./youtube-service.js";
import { pvpService } from "./pvp-service.js";
import { reaperService } from "./reaper-service.js";
import { baptismTimerService } from "./baptism-timer-service.js";
import { AUTOMATION_TRIGGERS, CALL_CHANNEL, isValidCueName, triggersForChannel } from "./automation-triggers.js";
import {
  APP_STATE_FAMILIES,
  APP_STATE_SOURCES,
  appStateRef,
  parseAppStateRef,
  type AppStateFamilyId,
  type AppStateSourceId,
} from "./app-state-sources.js";
import { boundCuePairs, cuePairs, stateBindingProblem } from "./cue-pairs.js";
import {
  BUILTIN_ID_PREFIX,
  builtinCueRules,
  builtinUnavailable,
  reservedCueNames,
} from "./builtin-cues.js";
import { cueStates, type CueCommand, type CueStateName } from "./cue-states.js";
import { notePressForLearning } from "./companion-state-probe.js";
import { cueLive } from "./cue-live.js";
import { CALL_TRIGGER_ID, calledCueName, cueKey, parseAliases } from "./cue-aliases.js";
import { serviceOccurrence } from "./service-key.js";
import { countdownStartMs, serviceRunning } from "./live-service-gate.js";
import { splRecorder } from "./spl-recorder.js";
import { stageController } from "./stage-controller.js";
import { plural } from "./plural.js";
import { SavedList } from "./saved-list.js";
import { withSteps } from "./rule-steps.js";
import { cueUsage, ownedByProblem, watchOwnedRules } from "./button-ownership.js";

/**
 * What updateRule accepts. `ownedBy: null` clears it, which is how a rule is
 * listed with the other commands; an absent key leaves it alone.
 */
type RulePatch = Partial<Omit<Rule, "id" | "ownedBy">> & { ownedBy?: OwnedBy | null };

/**
 * `rule` with its owner set the way a request means it: undefined leaves it alone,
 * `null` clears it (List it with the other cues), anything else sets it, whatever it
 * is, so the validator and not a truthiness test decides whether it is acceptable.
 */
function withOwner(rule: Rule, ownedBy: unknown): Rule {
  if (ownedBy === undefined) return rule;
  const { ownedBy: _before, ...rest } = rule;
  return ownedBy === null ? rest : { ...rest, ownedBy: ownedBy as OwnedBy };
}

/** What an update's log line adds about the Button, or nothing for a rule that has none.
 *  Built from stored ids, so the caller scrubs the whole of it. */
function ownerNote(before: OwnedBy | undefined, after: OwnedBy | undefined): string {
  if (after) return ` — belongs to button ${after.objectId} on view ${after.viewId}`;
  if (before) {
    return ` — no longer belongs to button ${before.objectId} on view ${before.viewId}; listed with the other commands`;
  }
  return "";
}

/** Why a call was refused. Each maps to one sentence the caller can speak. */
export type CueBlockReason =
  | "disabled"
  | "disarmed"
  | "service-live"
  | "planning-center-unknown"
  | "once-per-service"
  | "condition-not-met"
  | "cooldown"
  | "button-missing"
  | "integration-offline";

/**
 * What a call answers with. A STATUS plus a body, decided here rather than in
 * the route, so the refusal reasons live beside the guards that produce them.
 */
export type CueCallResult =
  | {
      status: 200;
      body: {
        ok: boolean;
        detail: string;
        simulated?: true;
        /**
         * What the pair's state variable said just before this call, for a cue
         * that is half of a BOUND pair. Absent for every other cue.
         */
        state?: CueStateName;
        /** The device was already in the state this call asked for: nothing was pressed. */
        skipped?: true;
        /**
         * How the press ended, as Run by hand words it: `fired`, `simulated` or
         * `failed`. Present on every call that reached the action; absent on a skip.
         * Read by the Home Assistant integration, so it is a contract.
         */
        outcome?: RunOutcome;
      };
    }
  | { status: 202; body: { confirm: string; expiresInSec: number } }
  | { status: 404; body: { error: string; reason: "unknown" } }
  | { status: 409; body: { error: string; reason: CueBlockReason; plan?: string } };

/** How a rule's action ended, as the log words it. */
export type RunOutcome = "fired" | "simulated" | "failed";

/**
 * What running a rule by hand answers with: a STATUS plus a body, decided here
 * so the refusals live beside the guards that produce them, as CueCallResult's do.
 */
export type RunNowResult =
  | { status: 200; body: { outcome: RunOutcome; detail: string } }
  | { status: 404 | 409 | 428; body: { error: string } };

/** How long a handed-out confirmation stays good. Long enough to say "yes",
 *  short enough that walking away cancels it. */
const CONFIRM_WINDOW_MS = 30_000;

/** A bound pair's press a call has sent and not yet heard back from. */
/** The settings that stop devices being driven: on at once, before their save. */
const SAFER_SETTINGS = ["disarmed", "simulate"] as const;
type SaferSetting = (typeof SAFER_SETTINGS)[number];

interface Pressing {
  want: "on" | "off";
  /** How the press ended, for a repeat that joins it. */
  done: Promise<{ ok: boolean; detail: string }>;
  settle: (ended: { ok: boolean; detail: string }) => void;
}

class AutomationEngine {
  private rules: Rule[] = [];
  /**
   * Every change to `rules` after init goes through here: see saved-list.ts. The
   * rules are never changed in place. At init `rules` IS the store's copy, so an
   * edit made in place changed what the store hands the next reader before the
   * save had landed, and a failed save left it there.
   */
  private readonly saved = new SavedList<Rule>({
    tag: "automation",
    noun: "rule",
    file: "automation-rules.json",
    read: () => this.rules,
    write: (list) => {
      this.rules = list;
    },
    save: (next) => automationStore.saveRules([...next]),
    switching: { off: (r) => ({ ...r, enabled: false }), back: (r, was) => ({ ...r, enabled: was.enabled }) },
  });
  /** Set at init when the rules file could not be read: see assertRulesRead(). */
  private rulesUnread: StoreReadError | null = null;
  private settings: AutomationSettings = { simulate: true, disarmed: false };
  /** Each disarm or simulate-on in effect in memory and not yet on disk, with
   *  the number of the ask that set it. See setSettings. */
  private owedSettings = new Map<SaferSetting, number>();
  private owedAsks = 0;
  /** Last snapshot seen per channel. Absent = not yet seeded. */
  private prev = new Map<string, unknown>();
  private lastFiredAt = new Map<string, number>();
  private firedForService = new Map<string, string>();
  private readonly warnedInvalidConditions = new Set<string>();
  /** The last pco:live snapshot off the bus, for oncePerService's occurrence.
   *  Preferred over stageController so the engine stays drivable by a broadcast
   *  alone — which is what makes oncePerService testable without the controller.
   *  The whole snapshot, not only a non-empty service-time id: keeping the last
   *  non-empty id let a plan with no service time inherit the previous one's. */
  private liveFromBus: PcoLiveDTO | null = null;
  /** ruleId -> the confirmation handed out and when it lapses. In memory only:
   *  a confirmation must not survive a restart, which is thirty seconds of
   *  nobody watching turning into a cue that fires on a call made yesterday. */
  private pendingConfirm = new Map<string, { token: string; expiresAt: number }>();
  /** Pair base -> the press a call has sent and not yet heard back from. See callByName. */
  private pressing = new Map<string, Pressing>();
  /** Rules skipBroken has already named, so a broken rule is one line, not one per broadcast. */
  private saidBroken = new Set<string>();
  private subscribed = false;
  /** Has init read the rules? Before that, a pass that wants to add rules writes the store and init loads them. */
  private rulesLoaded = false;
  private watchingViews = false;

  hasLoadedRules(): boolean {
    return this.rulesLoaded;
  }

  async init(): Promise<void> {
    await automationLog.init();
    // Populate the signal cache before any client can ask for the hello burst.
    await signalStore.init();
    this.rules = (await automationStore.loadRules()).map((stored) => {
      const { rule, malformed } = withSteps(stored);
      if (malformed.length > 0) {
        console.warn(
          `[automation] rule "${scrub(rule.name || rule.id)}" has no usable ${scrub(malformed.join(", "))}: kept, and it will not run until it is set up again`,
        );
      }
      return rule;
    });
    this.rulesLoaded = true;
    this.rulesUnread = automationStore.rulesUnreadable();
    this.settings = await automationStore.loadSettings();
    this.owedSettings.clear();
    // The rules file is not always something this app wrote. A restored config
    // archive, a hand edit, a merge of two installs: all three land here
    // unchecked, and until now the ONLY validation a cue ever got was on the
    // create and update routes. A name the routes would refuse therefore rides
    // in, and the consequences are downstream and silent — a base of
    // `__proto__` is half of the pair key everything from the states route to
    // the Home Assistant switch is keyed by.
    //
    // Reported, never deleted and never fatal. Deleting is destroying the
    // operator's own work to tidy something up; throwing means one bad line in
    // a restored archive is a server that will not boot. The line is the point:
    // "this cue would not save today" is a question somebody can answer, and
    // nothing said it before.
    for (const bad of this.cueProblemsIn(this.rules)) {
      console.warn(`[cues] rule "${scrub(bad.rule)}" would be refused if you saved it: ${scrub(bad.problem)}`);
    }
    // What the app itself offers, said once at boot. The count line is
    // otherwise emitted only by the first READ of the manifest, so an install
    // with no Home Assistant and no panel open said nothing at all about the
    // cues a console is bound to. Here rather than at the top of the file
    // because integration-manager calls this LAST, with every integration's
    // enabled flag already loaded.
    builtinCueRules(this.rules); // building them is what logs the count line
    // Re-seeding on every init is deliberate: a restart must never inherit stale
    // edges from the previous process.
    this.prev.clear();
    this.lastFiredAt.clear();
    // NOT an edge: which service each once-per-service rule has run for survives
    // a restart, or a mid-service update runs the cue again.
    const once = oncePairs(await onceStore.load());
    if (once.skipped > 0) {
      console.warn(
        `[automation] once-per-service record: ${scrub(plural(once.skipped, "unreadable entry", "unreadable entries"))} skipped; those rules may run again this service`,
      );
    }
    this.firedForService = new Map(once.pairs);
    this.pendingConfirm.clear();
    this.saidBroken.clear();
    this.pressing.clear();
    this.liveFromBus = null;

    // Said once per process however many times init runs: a Button that owned a
    // rule went with a views save, and the rule was kept.
    if (!this.watchingViews) {
      this.watchingViews = true;
      watchOwnedRules(() => this.rules);
    }

    if (!this.subscribed) {
      this.subscribed = true;
      addBroadcastListener((channel, payload) => {
        // Never recurse on our own channels.
        if (channel.startsWith("automation:")) return;
        // The TOP of a fire-and-forget chain: the bus does not await this and
        // there is no caller to hand a failure back to, so the operator is the
        // caller and the server log is the return value. Bare `void` made any
        // throw in here an unhandled rejection, which on Node's default is the
        // process exiting — observed from a rules file whose condition id was a
        // prototype member name, which made the registry lookup answer with
        // `Object` and `def.holds` throw. That particular lookup is fixed at the
        // table (see extern-keyed.ts); this is the backstop for the next one.
        this.handleBroadcast(channel, payload, Date.now()).catch((e: unknown) => {
          console.error(
            `[automation] evaluating "${scrub(channel)}" threw; rules on that channel did not run: ${scrubCause(errorMessage(e))}`,
          );
        });
      });
    }
  }

  /**
   * The rules in `rules` the write path would refuse, and why, each checked
   * against the others in that set rather than against the rules in memory.
   * What init reports for the file it loaded, and what a config restore
   * refuses an automation-rules.json for (see automation-store.ts).
   *
   * The SAME check the routes run — assertCueValid, with the rule excepted from
   * its own clash search — rather than a second copy of the grammar that would
   * drift from it. Returned rather than logged in place: the caller decides
   * what to tell the operator.
   */
  cueProblemsIn(rules: readonly Rule[]): { rule: string; problem: string }[] {
    const out: { rule: string; problem: string }[] = [];
    for (const rule of rules) {
      // A STORED RULE MAY NOT WEAR A BUILT-IN'S ID. `builtin:` is how every
      // reader tells a rule the app synthesised from one the operator saved —
      // the manifest's `builtin` flag, the cue picker's two groups — so a
      // restored archive or a hand edit carrying one would put the operator's
      // own rule in the Built in group, under a flag saying they cannot delete
      // something they can. Reported, never renamed: an id is what a layout's
      // cue button refers to, and rewriting it would break the binding to fix
      // a label.
      //
      // The write path cannot produce one — addRule assigns a fresh uuid and
      // updateRule keeps the rule's own id whatever the patch says — so this is the only way in,
      // and a restore writes the rules file raw with no other validation point.
      if (rule.id?.startsWith(BUILTIN_ID_PREFIX)) {
        out.push({
          rule: rule.name || rule.id,
          problem: `"${rule.id}" is reserved for the commands the app ships`,
        });
      }
      // Before the called-cue check below, which skips a rule on any other trigger:
      // that is exactly the rule an owner must not have.
      const owned = ownedByProblem(rule);
      if (owned) out.push({ rule: rule.name || rule.id, problem: owned });
      if (rule.trigger?.id !== CALL_TRIGGER_ID) continue;
      try {
        this.assertCueValid(rule, rule.id, rules);
      } catch (err) {
        out.push({ rule: rule.name || String(rule.trigger.params?.name ?? rule.id), problem: errorMessage(err) });
      }
    }
    return out;
  }

  listRules(): Rule[] {
    return this.rules.map((r) => ({ ...r }));
  }

  /**
   * The stored rules plus the ones the app ships. See builtin-cues.ts.
   *
   * What every CUE reader asks for — the call route, the manifest, the states
   * read and the generated Home Assistant config — and the only thing that ever
   * sees a built-in. `listRules()` is deliberately unchanged: the Automation
   * page, the export, the import and the config snapshot all read that one, and
   * a synthesised rule appearing there would be a rule an operator could edit
   * and could not delete.
   *
   * Built fresh on every call, because what is offered depends on which
   * integrations are enabled and on what ProVideoPlayer last reported. Nothing
   * is persisted.
   */
  rulesWithBuiltins(): Rule[] {
    return [...this.listRules(), ...builtinCueRules(this.rules)];
  }

  getSettings(): AutomationSettings {
    return { ...this.settings };
  }

  /**
   * Disarming and turning simulate on stop devices being driven, so they take
   * effect at once and stay in effect if their save fails, until a later save
   * writes them or a later patch turns them off. Arming and leaving simulate
   * wait for their save. Each save writes its own patch and any disarm or
   * simulate-on still owed, never the whole of memory, so overlapping calls lose
   * nothing: the store applies the patches in call order.
   */
  async setSettings(patch: Partial<AutomationSettings>): Promise<AutomationSettings> {
    const safer = SAFER_SETTINGS.filter((key) => patch[key] === true);
    for (const key of safer) this.owedSettings.set(key, ++this.owedAsks);
    if (safer.length > 0) {
      this.settings = { ...this.settings, ...this.owed() };
      broadcast("automation:settings", this.getSettings());
    }
    // Each ask is its own token, so a save cancels only what was owed when it
    // started, never a disarm asked again while it ran.
    const asked = new Map(this.owedSettings);
    try {
      // The patch wins over what is owed: an arm is written as an arm.
      const saved = await automationStore.saveSettings({ ...this.owed(), ...patch });
      // Each was written, or superseded by the patch that was. A save that
      // FAILS cancels nothing, so a failed arm leaves the disarm owed.
      for (const [key, ask] of asked) if (this.owedSettings.get(key) === ask) this.owedSettings.delete(key);
      // What was asked for while this save ran stays in effect over it.
      this.settings = { ...saved, ...this.owed() };
    } catch (e) {
      // Memory already holds what is owed, and nothing else changes until a save lands.
      if (this.owedSettings.size > 0) {
        console.warn(`[automation] settings not saved, applied now and written with the next settings save that lands: ${scrubCause(errorMessage(e))}`);
      } else {
        console.warn(`[automation] settings not saved, unchanged: ${scrubCause(errorMessage(e))}`);
      }
      throw e;
    } finally {
      broadcast("automation:settings", this.getSettings());
    }
    return this.getSettings();
  }

  /** The disarm and simulate-on in effect in memory and not yet on disk. */
  private owed(): Partial<AutomationSettings> {
    return Object.fromEntries([...this.owedSettings.keys()].map((key) => [key, true]));
  }

  /**
   * Refuse a cue whose name is blank, malformed or already taken — or whose
   * state binding could never be read.
   *
   * A cue name IS a URL and a Home Assistant entity id, and two rules answering
   * to one name means `POST /api/cues/projectors_off` picks whichever happens to
   * be first in the file. Checked on the way in, where it can still be a 400,
   * rather than resolved at call time where it would be a coin toss.
   *
   * FORMER NAMES ARE IN THE SAME NAMESPACE. A cue renamed after its Companion
   * button was relabelled keeps its old name as an alias, and that alias is a
   * live URL: a second rule allowed to claim it would take over an already
   * pasted Home Assistant switch, so `POST /api/cues/projectors_off` would start
   * driving something else with nothing anywhere saying so. Both directions are
   * refused — a name may not be another rule's former name, and a former name
   * may not be another rule's name.
   */
  private assertCueValid(
    rule: Pick<Rule, "trigger" | "ownedBy">,
    exceptId: string | null,
    rules: readonly Rule[] = this.rules,
  ): void {
    // A rule that belongs to a Button cannot leave Called by name: the Button is
    // bound to a cue, so any other trigger would leave it reading Not set.
    const owned = ownedByProblem(rule);
    if (owned) throw new Error(owned);
    if (rule.trigger?.id !== CALL_TRIGGER_ID) return;
    const name = calledCueName(rule.trigger);
    if (!name) throw new Error("A called command needs a name");
    if (!isValidCueName(name)) {
      throw new Error(`"${name}" is not a usable command name — use lower_snake_case`);
    }

    // A BUILT-IN'S NAME IS TAKEN. The app ships a rule answering to it, so a
    // stored rule under the same name would be two things behind one URL and
    // one Home Assistant entity id. Refused here, where it is still a 400
    // somebody can read, rather than resolved at call time where it would be a
    // coin toss.
    //
    // FORMER NAMES ARE RESERVED TOO. An alias is a live URL and a live Home
    // Assistant entity id — that is the whole reason aliases exist — so a rule
    // claiming `obs_record_on` as a former name takes the built-in's URL exactly
    // as claiming it as a name would, and suppresses the built-in on the way
    // past. Checked below, against the same set.
    //
    // Except for what the edited rule ALREADY answers to, its own name and its
    // own former names both: an install that built its own OBS pair before this
    // existed must stay editable, and renaming that rule must keep working — a
    // rename writes the old name into the alias list, so refusing it there
    // would make a legacy pair impossible to rename out of the way. The
    // built-in with that base is left out instead; see builtinCueRules, which
    // logs which and why.
    const editing = rules.find((r) => r.id === exceptId);
    const alreadyHeld = new Set(
      editing ? [this.cueNameOf(editing), ...this.cueAliasesOf(editing)] : [],
    );
    const reserved = reservedCueNames();
    if (!alreadyHeld.has(name) && reserved.has(name)) {
      throw new Error(`"${name}" is a built-in command`);
    }

    // One index of everything the OTHER rules answer to, so both checks below
    // read the same set. Names are written after the aliases, so a name wins the
    // wording when one rule's name is another's former name.
    const held = new Map<string, { rule: Rule; former: boolean }>();
    const others = rules.filter((r) => r.id !== exceptId);
    for (const r of others) {
      for (const alias of this.cueAliasesOf(r)) held.set(alias, { rule: r, former: true });
    }
    for (const r of others) {
      const n = this.cueNameOf(r);
      if (n) held.set(n, { rule: r, former: false });
    }

    const clash = held.get(name);
    if (clash) {
      throw new Error(
        clash.former
          ? `The command name "${name}" is a former name of "${clash.rule.name}"`
          : `The command name "${name}" is already used by "${clash.rule.name}"`,
      );
    }

    for (const alias of parseAliases(rule.trigger.params ?? {})) {
      if (!isValidCueName(alias)) {
        throw new Error(`"${alias}" is not a usable former command name — use lower_snake_case`);
      }
      if (alias === name) {
        throw new Error(`"${alias}" is this command's own name, not a former one`);
      }
      if (!alreadyHeld.has(alias) && reserved.has(alias)) {
        throw new Error(`"${alias}" is a built-in command`);
      }
      const takenBy = held.get(alias);
      if (takenBy) {
        throw new Error(
          takenBy.former
            ? `The former name "${alias}" is already a former name of "${takenBy.rule.name}"`
            : `The former name "${alias}" is already used by "${takenBy.rule.name}"`,
        );
      }
    }

    // The state binding, refused here rather than at read time: a variable name
    // Companion could not have is a switch that reads unknown forever, and
    // nothing about that says which rule is wrong. See cue-pairs.ts.
    const problem = stateBindingProblem(rule.trigger.params ?? {});
    if (problem) throw new Error(problem);
  }

  /**
   * The rules changed: tell the pages, and forget what a pair's state was.
   *
   * ONE method rather than the same two lines at three call sites — add, update
   * and remove — because the cue-state cache is invisible from here and the
   * copy that forgot to drop it is the one that reads five seconds stale. It
   * matters on save: a binding the operator has just changed is read back
   * through the OLD variable, and the row they are looking at contradicts what
   * they typed until the window passes. See cue-states.ts.
   */
  private rulesChanged(): void {
    this.saidBroken.clear();
    broadcast("automation:rules", { rules: this.listRules() });
    // The rules are demand too: a poll that only runs for one starts now, not at its next slow turn.
    subscriptionsChanged();
    cueStates.invalidate();
    // The cues manifest is a different audience — a Home Assistant integration
    // that is not a browser and does not read `automation:rules`. It watches a
    // VERSION, which goes up here and is announced on the `cues` channel.
    cueLive.rulesChanged();
  }

  /**
   * Throws while the rules in memory are the defaults of a file that could not
   * be read. Called by what would act on "there are no cues" outside this
   * process: Home Assistant removes an entity the manifest stops listing, so
   * an empty manifest from a failed read deleted every cue's entity. And by
   * every edit, which would otherwise go live before its save was refused.
   * Held until a restart, as the store's refusal is: these rules were read
   * once, at init.
   */
  assertRulesRead(): void {
    if (this.rulesUnread) throw this.rulesUnread;
  }

  async addRule(rule: Omit<Rule, "id">): Promise<Rule> {
    this.assertRulesRead();
    // A client that clears an owner by sending null on a create means "none".
    const next = withOwner({ ...rule, id: randomUUID() }, (rule as { ownedBy?: unknown }).ownedBy);
    await this.saved.edit((list) => {
      this.assertCueValid(next, null, list);
      return [...list, next];
    });
    const cue = calledCueName(next.trigger);
    console.log(
      `[automation] rule added "${scrub(next.name)}" (${scrub(next.id)})${scrub(cue ? ` as cue "${cue}"` : "")}` +
        (next.ownedBy ? ` for button ${scrub(next.ownedBy.objectId)} on view ${scrub(next.ownedBy.viewId)}` : ""),
    );
    this.rulesChanged();
    return next;
  }

  /**
   * Switching a rule off takes it out of service, so it stops firing at once and
   * stays off if its save fails (see saved-list.ts). Every other change, switching
   * one on included, waits for its save.
   *
   * `patch` may be a function of the rule and the list as they stand when the
   * save's turn comes, returning null to save nothing. A write decided from rules
   * read before an await uses it to check that what it decided from is still
   * there: built outside the turn, it overwrote an edit saved in between.
   */
  async updateRule(id: string, patch: RulePatch | ((rule: Rule, rules: readonly Rule[]) => RulePatch | null)): Promise<Rule[]> {
    this.assertRulesRead();
    const build = typeof patch === "function" ? patch : () => patch;
    // The merged rule is what must be valid, and what is then applied: `ownedBy`
    // is merged once, by withOwner, for the check and for the write alike.
    const merge = (list: readonly Rule[], r: Rule, built: RulePatch): Rule => {
      const { ownedBy, ...rest } = built;
      // The id is pinned: RulePatch excludes it, but a request body is cast to one, and a
      // patch carrying another rule's id moved this rule onto it, two rules sharing one.
      const merged = withOwner({ ...r, ...rest, id: r.id }, ownedBy);
      this.assertCueValid(merged, id, list);
      return merged;
    };
    const asked = this.rules.find((x) => x.id === id);
    if (!asked) throw new Error(`Automation: unknown rule ${id}`);
    // Checked against the rules now, so a patch refused outright switches nothing off.
    const first = build(asked, this.rules);
    if (!first) return this.listRules();
    merge(this.rules, asked, first);
    // What its turn saved: the rule before and after, or nothing if a newer removal took it.
    const turn: { saved?: { before: Rule; after: Rule } } = {};
    const change = (list: readonly Rule[]): readonly Rule[] => {
      const r = list.find((x) => x.id === id);
      const built = r && build(r, list);
      if (!r || !built) return list;
      const after = merge(list, r, built);
      turn.saved = { before: r, after };
      return list.map((x) => (x.id === id ? after : x));
    };
    await this.saved.update(id, first.enabled === false, change, () => this.rulesChanged());
    if (!turn.saved) return this.listRules();
    const { before, after: r } = turn.saved;
    await this.forgetSignal(before, r);
    console.log(`[automation] rule updated "${scrub(r.name)}" (${scrub(id)})${scrub(ownerNote(before.ownedBy, r.ownedBy))}`);
    // A cue's name is a URL somebody else holds. When it changes or goes, "a console
    // button reads Unbound" needs a line to be traced back to.
    const cueBefore = calledCueName(before.trigger);
    const cueAfter = calledCueName(r.trigger);
    if (cueBefore && cueBefore !== cueAfter) {
      console.log(
        `[automation] cue "${scrub(cueBefore)}" ${scrub(cueAfter ? `is now "${cueAfter}"` : "is no longer a cue")} (rule "${scrub(r.name)}")`,
      );
    }
    this.rulesChanged();
    return this.listRules();
  }

  /** Out of service at once, like switching it off: see updateRule. */
  async removeRule(id: string): Promise<Rule[]> {
    this.assertRulesRead();
    // The name has to be read before the removal — afterwards the rule is gone and
    // the log line that says which 300 rules went is the only record left.
    const gone = this.rules.find((r) => r.id === id);
    if (!gone) return this.listRules();
    const saving = this.saved.withdraw(id, "remove");
    this.rulesChanged();
    await saving;
    this.warnedInvalidConditions.delete(id);
    // After the save, not before: a removal that did not save comes back at the
    // next restart, and must come back with the service it already ran in.
    await this.forgetOnce(gone);
    await this.forgetSignal(gone);
    // A cue's name is a URL somebody else holds, and Buttons name it: say which went and how many are left pressing nothing.
    const cue = calledCueName(gone.trigger);
    const pressing = cue ? (cueUsage(stageController.getState().views)[cueKey(cue)] ?? []).length : 0;
    if (cue) {
      console.log(
        `[automation] rule removed "${scrub(gone.name)}" (${scrub(id)}) as cue "${scrub(cue)}", ${scrub(plural(pressing, "Button still names", "Buttons still name"))} it`,
      );
    } else {
      console.log(`[automation] rule removed "${scrub(gone.name)}" (${scrub(id)})`);
    }
    return this.listRules();
  }

  /**
   * Run a rule's action once, now, on behalf of an operator at a console.
   *
   * The ONE manual path: the row's Run button and the editor's Test both come
   * here. It bypasses what decides WHEN a rule fires — the trigger, the
   * conditions, the cooldown, oncePerService and the rule's own switch — because
   * the operator has decided it should. It does not bypass what decides WHETHER
   * anything may act: simulate (the action's own `simulate` flag) and the disarm
   * switch (refused 409). A rule marked confirmRequired needs `confirmed`, so a
   * stray API call cannot skip the question the console asks.
   *
   * Sets lastFiredAt, so a later automatic fire sees the cooldown. Does NOT set
   * oncePerService: "once per service" is about the automatic fire, and a button
   * press during rehearsal should not use it up.
   *
   * Built-in cues are runnable too: they are looked up in rulesWithBuiltins.
   */
  async runNow(id: string, opts: { caller: string; confirmed?: boolean }): Promise<RunNowResult> {
    const rule = this.rulesWithBuiltins().find((r) => r.id === id);
    if (!rule) {
      console.warn(`[automation] run by hand from ${scrub(opts.caller)}: unknown rule ${scrub(id)}`);
      return { status: 404, body: { error: `There is no rule ${id}` } };
    }
    const refuse = (status: 409 | 428, error: string, why: string): RunNowResult => {
      this.log(rule, "suppressed", `${error} (manual)`, opts.caller);
      console.warn(`[automation] "${scrub(rule.name)}" run by hand from ${scrub(opts.caller)}: refused (${scrub(why)})`);
      return { status, body: { error } };
    };
    if (this.settings.disarmed) {
      return refuse(409, "Automation is disarmed, so nothing will run", "disarmed");
    }
    if (rule.confirmRequired && opts.confirmed !== true) {
      return refuse(428, `"${rule.name}" is marked confirm before running; send confirmed: true`, "confirm-required");
    }
    // A bound pair's press is one press, whoever asks: a Run while a call's
    // press of the same state is in flight joins it rather than pressing the
    // toggle a second time, and a Run's own press is what a call after it is
    // compared against (see pairPress).
    const desired = this.desiredStateOf(rule);
    const sending = desired ? this.pressing.get(desired.base) : undefined;
    if (desired && sending?.want === desired.want) {
      const joined = await this.joinPress(rule, desired, sending, opts.caller);
      if (joined.ok) this.log(rule, "skipped", `${joined.detail}, not pressed (manual)`, opts.caller);
      console.log(
        `[automation] "${scrub(rule.name)}" run by hand from ${scrub(opts.caller)}: joined a press in flight (${scrub(joined.detail)})`,
      );
      return { status: 200, body: { outcome: joined.ok ? "fired" : "failed", detail: joined.detail } };
    }
    this.lastFiredAt.set(rule.id, Date.now());
    const result = await this.pairPress(desired, () => this.runAction(rule, "manual", opts.caller));
    console.log(
      `[automation] "${scrub(rule.name)}" run by hand from ${scrub(opts.caller)}: ${scrub(result.outcome)} (${scrub(result.detail)})`,
    );
    return { status: 200, body: { outcome: result.outcome, detail: result.detail } };
  }

  // ── Called cues ────────────────────────────────────────────────────────────

  /** Rules whose trigger is `call.by-name`, in rule order. */
  cueRules(): Rule[] {
    return this.rules.filter((r) => r.trigger.id === CALL_TRIGGER_ID).map((r) => ({ ...r }));
  }

  /** The cue name a rule answers to, or "" when it is not a cue at all. */
  cueNameOf(rule: Rule): string {
    return calledCueName(rule.trigger);
  }

  /** The former names a rule also answers to, oldest first. See cue-aliases.ts. */
  cueAliasesOf(rule: Rule): string[] {
    if (rule.trigger.id !== CALL_TRIGGER_ID) return [];
    return parseAliases(rule.trigger.params);
  }

  /**
   * Fire a cue by name, on behalf of an identified caller.
   *
   * Everything a triggered rule is subject to still applies — disarm, the rule's
   * own switch, its conditions, its cooldown — because a cue IS a rule and giving
   * it a second, looser path through the engine is how the guards drift apart.
   * What a call adds is that every outcome, including every refusal, comes back
   * as a status and a sentence somebody can read out loud, and lands in the
   * activity log with the caller on it.
   */
  async callByName(
    name: string,
    opts: { caller: string; confirm?: string | null; now?: number },
  ): Promise<CueCallResult> {
    const now = opts.now ?? Date.now();
    const wanted = cueKey(name);
    // NAMES FIRST, then former names. A live name always wins: a rule that is
    // called by its own name must never be shadowed by another rule that used to
    // be called that.
    // BUILT-INS INCLUDED, and the stored rules first in the list, so a stored
    // rule that owns a built-in's name resolves to itself. builtinCueRules
    // leaves that built-in out anyway; this is the belt to its braces.
    const callable = this.rulesWithBuiltins();
    const found =
      wanted === ""
        ? undefined
        : (callable.find((r) => this.cueNameOf(r) === wanted) ??
          callable.find((r) => this.cueAliasesOf(r).includes(wanted)));

    // What the log line calls this call. A call through a former name says both,
    // with an arrow — otherwise the only trace of a Home Assistant still holding
    // a stale name is a line naming a cue nobody can find in the rules list.
    // Scrubbed as one string at each log site below; see scrub.ts.
    const canonical = found ? this.cueNameOf(found) : wanted;
    const said = canonical === wanted ? wanted : `${wanted} → ${canonical}`;

    const unknown = (): CueCallResult => {
      console.warn(`[cues] ${scrub(wanted)} by ${scrub(opts.caller)}: blocked (unknown)`);
      return { status: 404, body: { error: `There is no command called ${wanted}`, reason: "unknown" } };
    };
    if (!found) return unknown();
    /** The rule this call acts on: re-read after the state read, which may outlast an edit. */
    let rule: Rule = found;

    const blocked = (
      reason: CueBlockReason,
      sentence: string,
      extra: Record<string, string> = {},
    ): CueCallResult => {
      // A condition that did not hold is logged as such whichever condition it
      // was — `service-live` is a reason code for the CALLER, not a different
      // kind of outcome, and logging it as a plain suppression would hide it
      // from anyone filtering the activity log for gated rules.
      const outcome =
        reason === "condition-not-met" ||
        reason === "service-live" ||
        reason === "planning-center-unknown"
          ? "condition-not-met"
          : "suppressed";
      this.log(rule, outcome, sentence, opts.caller);
      console.warn(`[cues] ${scrub(said)} by ${scrub(opts.caller)}: blocked (${scrub(reason)})`);
      return { status: 409, body: { error: sentence, reason, ...extra } };
    };

    // Every guard on whether this call may act, on the rule as it stands now. Run
    // again after the state read below, because the read can take Companion's
    // whole timeout and the rule or the disarm switch may change meanwhile.
    const refusal = (r: Rule): CueCallResult | null => {
      if (!r.enabled) {
        return blocked("disabled", `The command ${wanted} is switched off`);
      }
      if (this.settings.disarmed) {
        return blocked("disarmed", "Automation is disarmed, so nothing will run");
      }
      // The button this cue presses is not in Companion's export any more. Refused
      // before the conditions, because it is the one refusal that no amount of
      // waiting fixes — a caller told "not right now" would try again all morning.
      // The action itself refuses too, for every other way a rule can fire.
      if (r.action.id === "companion.press") {
        const f = readFingerprint(r.action.params);
        if (f.status === "missing") {
          return blocked("button-missing", missingSentence(f));
        }
      }

      // A built-in whose integration is down (Next item with Planning Center
      // disconnected): offered so the entity stays put, refused so nothing reaches
      // an API that is not there. Same place and same reason as button-missing.
      const offline = builtinUnavailable(r);
      if (offline !== null) return blocked("integration-offline", offline);

      const ctx = this.conditionCtx();
      const failing = this.failingCondition(r, ctx, now);
      if (failing !== null) {
        // `service.is-not-live` is called out by name because it is the guard that
        // exists for this feature — "not during a service" — and a caller reading
        // "a condition did not hold" down a phone line learns nothing. Its three
        // failing answers are three different things to say.
        if (failing === "service.is-not-live") {
          const plan = stageController.getState().planTitle;
          switch (serviceQuietness(ctx, now)) {
            case "live":
              return blocked("service-live", plan ? `${plan} is live` : "A service is live", plan ? { plan } : {});
            case "starting":
              return blocked(
                "service-live",
                plan ? `${plan} is about to start` : "A service is about to start",
                plan ? { plan } : {},
              );
            case "unknown":
              // Logged as well as answered: an operator hearing "I cannot tell"
              // needs somewhere to find out that PCO is the thing that is broken.
              console.warn(
                `[cues] ${scrub(said)} by ${scrub(opts.caller)}: Planning Center state is unreadable, refusing`,
              );
              return blocked(
                "planning-center-unknown",
                "I cannot tell whether a service is running — Planning Center is not answering",
              );
            case "quiet":
              // Unreachable: the condition holds when it is quiet. Falls through to
              // the generic wording rather than claiming a service is live.
              break;
          }
        }
        const label = AUTOMATION_CONDITIONS[failing]?.label ?? failing;
        return blocked("condition-not-met", `Not right now — ${label.toLowerCase()} is not satisfied`);
      }
      return null;
    };
    const refused = refusal(rule);
    if (refused) return refused;

    // DESIRED STATE, and only here — ABOVE the cooldown on purpose.
    //
    // A bound pair knows what its device is actually doing, so a call asking for
    // the state it is already in presses nothing: a Home Assistant switch that
    // repeats `turn_on`, or an assistant that hears "lights on" twice, would
    // otherwise press a TOGGLE button twice and leave the light off. Below the
    // cooldown it would almost never run for the case it exists for — a repeat
    // arrives about two seconds apart and every imported cue carries a three
    // second cooldown, so the repeat was answered 409 `cooldown`, which is an
    // ERROR in Home Assistant's log for a call that was correct and needed
    // nothing done. "Already on" is the true answer and a 200.
    //
    // The cooldown is still the backstop, and still ahead of the press: a second
    // call whose state DISAGREES falls straight through to it, which is the case
    // where the device has not yet caught up with the first press.
    //
    // AND THE READING IS NOT ALWAYS THE TRUTH. Companion polls the device on its
    // own interval, so for a second or two after a press the variable still
    // holds the old value. Inside the settle window (cue-states' SETTLE_MS) the
    // last command is what a call is compared against instead: the same state
    // skips, the opposite presses whatever the variable says. Flipping a switch
    // in Apple Home twice quickly hit exactly that gap — the `_off` read the
    // pre-press `off`, answered "already off", pressed nothing, and the light
    // stayed on.
    //
    // Deliberately NOT in runAction and NOT on the bus path: a rule the engine
    // fires from a trigger of its own has already decided that the press is what
    // it wants, and a state read there would put a Companion round trip — and a
    // Companion that is down — in the way of every triggered press. This is the
    // call route only, where the caller is a voice assistant or a home
    // automation system that may repeat itself.
    const desired = this.desiredStateOf(rule);
    let state: CueStateName | null = null;
    if (desired) {
      const skip = (detail: string, extra: { state?: CueStateName } = {}): CueCallResult => {
        this.log(rule, "skipped", `${detail}, not pressed`, opts.caller);
        console.log(`[cues] ${scrub(said)} by ${scrub(opts.caller)}: ${scrub(detail)}, not pressed`);
        // No `simulated` flag, in simulate mode or out of it: nothing was
        // dispatched and nothing WOULD have been, so there is no simulation to
        // report. `skipped: true` is the whole answer.
        return { status: 200, body: { ok: true, detail, ...extra, skipped: true } };
      };

      // INSIDE THE SETTLE WINDOW the last COMMAND outranks the reading, and the
      // variable is not consulted for the decision at all. See SETTLE_MS: the
      // reading lags the press it is supposed to reflect, so a repeat compared
      // against it is answered from before the press it is repeating.
      // A repeat of a press still being sent joins it: it waits, and answers with
      // how that press ended rather than "just pressed" for a press that failed.
      // Checked without awaiting, so a call that does not join keeps going in the
      // same turn; only a call that joins waits, and it then answers and returns.
      const sameInFlight = (): Pressing | null => {
        const sending = this.pressing.get(desired.base);
        return sending?.want === desired.want ? sending : null;
      };
      const join = async (sending: Pressing): Promise<CueCallResult> => {
        const joined = await this.joinPress(rule, desired, sending, opts.caller);
        if (joined.ok) return skip(joined.detail);
        console.warn(`[cues] ${scrub(said)} by ${scrub(opts.caller)}: joined a press that failed`);
        return { status: 200, body: { ok: false, detail: joined.detail, outcome: "failed" } };
      };
      const sendingFirst = sameInFlight();
      if (sendingFirst) return join(sendingFirst);
      let command = this.commanded(desired.base, now);
      if (command === desired.want) {
        // No read: nothing the variable could say would change this, and a
        // Companion that is down would make an idempotent repeat wait three
        // seconds to be told nothing.
        return skip(`already ${desired.want} (just pressed)`);
      }

      const read = await this.readCueState(desired.base);
      // After the await, everything is asked again of the rule as it stands now:
      // it may have been deleted, switched off or disarmed, and a press of this
      // pair may have started. Nothing awaits from here to the press.
      //
      // A command deleted meanwhile answers 404, as a call naming it after the
      // delete would: it no longer exists, where a disarmed or switched-off one
      // still does and is refused 409.
      const current = this.rulesWithBuiltins().find((r) => r.id === rule.id);
      if (!current) return unknown();
      rule = current;
      const refusedNow = refusal(rule);
      if (refusedNow) return refusedNow;
      const sendingLater = sameInFlight();
      if (sendingLater) return join(sendingLater);
      command = this.commanded(desired.base, now);
      if (command === desired.want) return skip(`already ${desired.want} (just pressed)`);
      state = read.state;
      if (command) {
        // The OPPOSITE of what was just commanded. It presses whatever the
        // variable says — and when the variable contradicts it, that is the
        // stale reading this window exists for, and the operator gets a line
        // saying the press went ahead against it.
        if (state === desired.want) {
          console.log(
            `[cues] ${scrub(said)} by ${scrub(opts.caller)}: pressed against a stale reading ` +
              `(${scrub(read.value)}) inside the settle window`,
          );
        }
      } else if (state === desired.want) {
        return skip(`already ${desired.want}`, { state });
      }
    }

    // oncePerService applies to a CALL exactly as it does to a triggered fire —
    // it was read from the rule and silently ignored here, so "the pre-service
    // announcement, once" ran as often as anybody asked for it. Checked before
    // the confirmation so a cue that cannot run is not answered "say that again".
    const suppression = this.suppressionFor(rule, now);
    if (suppression?.reason === "cooldown") {
      return blocked("cooldown", `${wanted} just ran — try again in ${plural(suppression.remaining, "second")}`);
    }
    if (suppression) return blocked("once-per-service", `${wanted} has already run for this service`);

    if (rule.confirmRequired) {
      const pending = this.pendingConfirm.get(rule.id);
      const presented = String(opts.confirm ?? "").trim();
      const valid = !!pending && pending.expiresAt > now && presented !== "" && secretsMatch(presented, pending.token);
      if (!valid) {
        const token = randomUUID();
        this.pendingConfirm.set(rule.id, { token, expiresAt: now + CONFIRM_WINDOW_MS });
        this.log(rule, "suppressed", `awaiting confirmation (${CONFIRM_WINDOW_MS / 1000}s)`, opts.caller);
        console.log(`[cues] ${scrub(said)} by ${scrub(opts.caller)}: blocked (confirm-required)`);
        return { status: 202, body: { confirm: token, expiresInSec: CONFIRM_WINDOW_MS / 1000 } };
      }
      this.pendingConfirm.delete(rule.id);
    }

    const marked = this.markFired(rule, now);
    const result = await this.pairPress(desired, () => this.runAction(rule, `call by ${opts.caller}`, opts.caller));
    await marked;
    // "dispatched (simulated)" and not a bare "dispatched": in simulate mode the
    // line read identically to a real press while nothing reached a device, so
    // an operator reading /log with the projectors dark had nothing to go on.
    // The response body already carried the flag; the log threw it away.
    const verdict = !result.ok
      ? "blocked (action-failed)"
      : this.settings.simulate
        ? "dispatched (simulated)"
        : "dispatched";
    console.log(`[cues] ${scrub(said)} by ${scrub(opts.caller)}: ${scrub(verdict)}`);
    // A pair with NO binding whose connections the verified table does not
    // cover: the press is what learning has to watch, because a variable's two
    // values can only be read off a device that has just been told to move.
    // Fire and forget — the window is eight seconds and the caller is a voice
    // assistant holding the line. Same three conditions as the settling command:
    // a simulated or failed press moved nothing, so there is nothing to watch.
    if (!desired && result.ok && !this.settings.simulate) {
      const learning = this.learningPressOf(rule);
      if (learning) notePressForLearning(learning);
    }
    // `state` is what was read BEFORE the press — including `unknown`, which is
    // the caller's evidence that the press went ahead without knowing what the
    // device was doing rather than because the device needed it.
    const body = state === null ? { ...result } : { ...result, state };
    // Simulate is on by default on a fresh install, and a call that answers a
    // plain 200 while nothing reached a device is a switch in Home Assistant
    // that flips with the projectors still off. The flag is how a caller can
    // tell; `detail` already reads "would press …".
    return this.settings.simulate
      ? { status: 200, body: { ...body, simulated: true } }
      : { status: 200, body };
  }

  /**
   * Send a bound pair's press, as a call or a Run does.
   *
   * The press is this pair's command from the moment it is sent, not from when
   * it returns: a repeat arriving while it is in flight joins it, not a second
   * press of a toggle. Registered before the first await, so nothing can start
   * between the caller's in-flight check and this. Only a real press: outside
   * simulate, and `desired` set.
   */
  private async pairPress<T extends { ok: boolean; detail: string }>(
    desired: CueCommand | null,
    press: () => Promise<T>,
  ): Promise<T> {
    if (!desired || this.settings.simulate) return press();
    let settle: Pressing["settle"] = () => {};
    const done = new Promise<{ ok: boolean; detail: string }>((resolve) => (settle = resolve));
    const inFlight: Pressing = { want: desired.want, done, settle };
    this.pressing.set(desired.base, inFlight);
    let result: T | undefined;
    try {
      result = await press();
      return result;
    } finally {
      // THE PRESS IS REMEMBERED: what the variable holds is from before it,
      // so the press is what a repeat is compared against for SETTLE_MS, and
      // cue-states re-reads until the device catches up. Only a press that
      // reached a device. In the same turn as it stops being the press in
      // flight, so no repeat finds neither.
      if (result?.ok) cueStates.noteCommand(desired);
      inFlight.settle(result ?? { ok: false, detail: "the press did not finish" });
      if (this.pressing.get(desired.base) === inFlight) this.pressing.delete(desired.base);
    }
  }

  /** Wait for a press of the same state already in flight, and answer with how it
   *  ended: "just pressed", or its failure, which goes in the Activity log as this
   *  ask's own. A success is logged by the caller, as the skip it answers with. */
  private async joinPress(
    rule: Rule,
    desired: CueCommand,
    sending: Pressing,
    caller: string,
  ): Promise<{ ok: boolean; detail: string }> {
    const first = await sending.done;
    if (first.ok) return { ok: true, detail: `already ${desired.want} (just pressed)` };
    this.log(rule, "failed", `joined a press that failed: ${first.detail}`, caller);
    return { ok: false, detail: first.detail };
  }

  /** What a bound pair was last told, by a press still in flight or one still settling (cue-states' SETTLE_MS), or null. */
  private commanded(base: string, now: number): "on" | "off" | null {
    return this.pressing.get(base)?.want ?? cueStates.commandedWithin(base, now)?.want ?? null;
  }

  /**
   * The pair half this cue is and the state a press would be asking for, or
   * null when this cue is not half of a BOUND pair.
   *
   * By rule id rather than by name, so a call that arrived through a former name
   * resolves to the same half. An unbound pair returns null and is never read
   * for: there is nothing to read, and a call on one must not pay a Companion
   * round trip to find that out.
   */
  private desiredStateOf(rule: Rule): CueCommand | null {
    if (rule.trigger.id !== CALL_TRIGGER_ID) return null;
    // Over the BUILT-INS too: a built-in switch is a bound pair, and without it
    // here `POST /api/cues/obs_record_on` said twice would send a second Start
    // to a recorder that is already running rather than answering "already on".
    for (const pair of cuePairs(this.rulesWithBuiltins())) {
      const binding = pair.binding;
      if (binding === null) continue;
      // The whole binding, not just the base: what a press COMMANDS is the
      // variable and the value it will hold once the device catches up, and
      // cue-states needs both to re-read it. Read from the pair here so nothing
      // downstream has to resolve the pair a second time.
      const of = (want: "on" | "off"): CueCommand => ({ base: pair.base, want, binding });
      if (pair.on.id === rule.id) return of("on");
      if (pair.off.id === rule.id) return of("off");
    }
    return null;
  }

  /**
   * The pair half this cue is when its pair is LEARNING, or null.
   *
   * The mirror of desiredStateOf for the other case: a pair with no binding at
   * all, whose `_on` half carries the candidate variables a probe found. The
   * params travel with it because the watcher decides from them whether there
   * is anything to watch, and reading them again over there would be a second
   * walk of the rules.
   */
  private learningPressOf(
    rule: Rule,
  ): { ruleId: string; base: string; want: "on" | "off"; params: Record<string, string | number> } | null {
    if (rule.trigger.id !== CALL_TRIGGER_ID) return null;
    // LEARNING IS COMPANION-ONLY. It watches what a module variable does when a
    // BUTTON is pressed, so a pair whose halves drive something else — a REAPER
    // transport cue — has nothing to watch and no fingerprint to read. Guarded
    // here rather than trusted to notePressForLearning's empty-candidates early
    // return: the candidates are written by the probe, and "the probe cannot
    // reach this pair today" is an invariant three modules away.
    if (rule.action.id !== "companion.press") return null;
    for (const pair of cuePairs(this.rules)) {
      if (pair.binding !== null) continue;
      const want = pair.on.id === rule.id ? "on" : pair.off.id === rule.id ? "off" : null;
      if (!want) continue;
      // The `_on` half's params, whichever half was pressed: that is where the
      // candidates and the learning state live, exactly as the binding does.
      return { ruleId: pair.on.id, base: pair.base, want, params: pair.on.trigger.params };
    }
    return null;
  }

  /**
   * What a bound pair's device is doing, through the SAME read the states route
   * uses — its five second cache, its parallel reads and its three second
   * timeout. A second fetch path here would be a second thing to keep in step
   * with Companion's API and a second cache to go stale.
   *
   * Never throws and never blocks: anything it cannot answer is `unknown`, and
   * an unknown state presses.
   */
  private async readCueState(base: string): Promise<{ state: CueStateName; value: string | null }> {
    try {
      const answer = await cueStates.read();
      const row = answer.states.get(base);
      return { state: row?.state ?? "unknown", value: row?.value ?? null };
    } catch (err) {
      // NOT swallowed: "unknown" IS the failure, returned to the caller — it
      // comes back in the call's answer as `state: "unknown"` and presses. The
      // alternative is a cue that cannot be run at all because a read failed,
      // which is the one thing this feature must never cause. The reason is
      // logged here because nothing downstream carries it.
      console.warn(`[cues] state of ${scrub(base)} could not be read: ${scrubCause(errorMessage(err))}`);
      return { state: "unknown", value: null };
    }
  }

  /** Exposed for tests — drives the engine with a synthetic broadcast. */
  async __handleBroadcast(channel: string, payload: unknown, now: number): Promise<void> {
    return this.handleBroadcast(channel, payload, now);
  }

  private async handleBroadcast(channel: string, payload: unknown, now: number): Promise<void> {
    // Track the live snapshot straight off the bus, before any early return —
    // oncePerService keys on it and must not depend on evaluation order.
    if (channel === "pco:live" && payload && typeof payload === "object") {
      this.liveFromBus = payload as PcoLiveDTO;
    }

    const triggers = triggersForChannel(channel);
    if (triggers.length === 0) return;

    const had = this.prev.has(channel);
    const prev = this.prev.get(channel) ?? null;
    this.prev.set(channel, payload);
    // SEEDING: the first snapshot on a channel establishes a baseline and is never
    // evaluated. This is what stops a restart mid-service firing everything.
    if (!had) return;

    for (const { id } of this.rules) {
      // Read live after every await, never from the pass's start: a rule disarmed,
      // switched off or deleted while an earlier rule's action ran must not fire.
      // Nothing awaits between here and the action.
      if (this.settings.disarmed) return;
      const rule = this.rules.find((r) => r.id === id);
      if (!rule) continue;
      try {
        await this.evaluate(rule, channel, prev, payload, now);
      } catch (e) {
        // The per-rule guard, and the intended handling: one rule that throws (a
        // restored rule's step the trigger or condition cannot read) is skipped and
        // said once, and the rest of the pass runs. Not returned: the bus is the
        // caller and can do nothing with it, so it goes to the operator instead.
        this.skipBroken(rule, errorMessage(e));
      }
    }
  }

  private async evaluate(
    rule: Rule,
    channel: string,
    prev: unknown,
    payload: unknown,
    now: number,
  ): Promise<void> {
    if (!rule.enabled) return;
    const trigger = AUTOMATION_TRIGGERS[rule.trigger.id];
    if (!trigger || trigger.channel !== channel) return;
    // A CALLED cue never fires from the bus. `didFire` returns false for it as
    // well, but that is the trigger author's discipline and this is the
    // engine's: a cue that pressed a real button because a snapshot changed is
    // the one failure this whole feature must not have.
    if (trigger.channel === CALL_CHANNEL) return;
    if (!trigger.didFire(prev, payload, rule.trigger.params, now)) return;

    if (this.failingCondition(rule, this.conditionCtx(), now) !== null) {
      this.log(rule, "condition-not-met", "a condition did not hold");
      return;
    }

    const suppression = this.suppressionFor(rule, now);
    if (suppression) {
      this.log(
        rule,
        "suppressed",
        suppression.reason === "cooldown" ? `cooldown (${suppression.remaining}s remaining)` : "already fired this service",
      );
      return;
    }

    const marked = this.markFired(rule, now);
    await this.runAction(rule, "trigger");
    await marked;
  }

  /**
   * Note that a rule is firing now: its cooldown starts, and a once-per-service
   * rule is held to this service in memory at once and on disk alongside the
   * action. Resolves when the write lands. A simulated run is not held: nothing
   * was sent, so the real run is still owed; a failed real run is, since it may
   * have part-reached a device.
   *
   * One entry per rule, replaced when it next fires, and dropped when the rule
   * is removed (forgetOnce); one that drop missed is dropped here. Not pruned
   * when a service ends: a service can be
   * reopened inside ten minutes of its end (see docs/automation.md), and an
   * entry for a finished service never matches the next one anyway.
   */
  private markFired(rule: Rule, now: number): Promise<void> {
    this.lastFiredAt.set(rule.id, now);
    const key = rule.oncePerService ? this.serviceKey() : null;
    if (!key) return Promise.resolve();
    if (this.settings.simulate) {
      console.log(`[automation] rule "${scrub(rule.name)}" ran simulated: not counted against once per service`);
      return Promise.resolve();
    }
    this.firedForService.set(rule.id, key);
    return onceStore
      .update((stored) => [
        ...oncePairs(stored).pairs.filter(([id]) => id !== rule.id && this.hasRule(id)),
        [rule.id, key],
      ])
      .then(
        () => undefined,
        (e: unknown) => {
          // Not returned: the action has already gone ahead, so no caller can act
          // on it, and memory still holds the rule to this service. The operator
          // is told instead, in the Activity log and on /log (log() writes both).
          this.log(
            rule,
            "failed",
            `ran, but could not save that it ran this service; a restart before it ends could run it again: ${scrubCause(errorMessage(e))}`,
          );
        },
      );
  }

  /** Drop a removed rule's once-per-service entry, in memory and on disk. */
  private async forgetOnce(rule: Rule): Promise<void> {
    if (!this.firedForService.delete(rule.id)) return;
    try {
      await onceStore.update((stored) => oncePairs(stored).pairs.filter(([id]) => id !== rule.id));
    } catch (e) {
      // Not returned: the rule is gone and saved gone, and its entry can match
      // no rule; the next once-per-service rule to fire drops it again.
      console.warn(
        `[automation] could not drop the once-per-service record of removed rule "${scrub(rule.name)}", the next fire drops it: ${scrubCause(errorMessage(e))}`,
      );
    }
  }

  /**
   * The Companion signal `before` set, taken out once no rule sets it: the rule was
   * removed (no `after`), or saved setting another signal or none. Read after the save,
   * against the rules saved, so a signal another rule still sets is kept, and a save
   * refused keeps it too. A value nothing sets any more is a route Companion keeps
   * acting on.
   */
  private async forgetSignal(before: Rule, after?: Rule): Promise<void> {
    const name = signalSetBy(before.action);
    if (!name || (after && signalSetBy(after.action) === name)) return;
    if (this.rules.some((r) => signalSetBy(r.action) === name)) return;
    try {
      if (await signalStore.remove(name)) {
        if (after) console.log(`[automation] signal "${scrub(name)}" removed: no rule sets it now that "${scrub(before.name)}" was changed`);
        else console.log(`[automation] signal "${scrub(name)}" removed: no rule sets it now that "${scrub(before.name)}" is gone`);
      }
    } catch (e) {
      // Not returned, as forgetOnce: the rule's change is saved and is what the caller
      // asked for. The signal stays until a rule sets it again, and this line names it.
      console.warn(`[automation] could not remove signal "${scrub(name)}", which no rule sets: ${scrubCause(errorMessage(e))}`);
    }
  }

  /** A stored rule or a built-in with this id: what a once-per-service entry may still be for. */
  private hasRule(id: string): boolean {
    return id.startsWith(BUILTIN_ID_PREFIX) || this.rules.some((r) => r.id === id);
  }

  /** Say once per rule, until the rules next change, that a rule was skipped: in
   *  the Activity log and on /log, which log() writes both of. Its entry reads only
   *  the steps' ids, which withSteps made strings for every rule in memory. */
  private skipBroken(rule: Rule, why: string): void {
    if (this.saidBroken.has(rule.id)) return;
    this.saidBroken.add(rule.id);
    // By its id when it has no name: a hand-edited rule may have none.
    this.log(rule.name ? rule : { ...rule, name: rule.id }, "failed", `skipped, the other rules still run: ${scrubCause(why)}`);
  }

  private failingCondition(rule: Rule, ctx: ConditionCtx, now: number): string | null {
    return firstFailingCondition(rule.conditions, ctx, now, (condition) => {
      if (this.warnedInvalidConditions.has(rule.id)) return;
      this.warnedInvalidConditions.add(rule.id);
      console.warn(`[automation] Rule "${scrub(rule.name)}" (${scrub(rule.id)}) has invalid values for ${scrub(condition.label)}.`);
    });
  }

  /** Why this rule may not fire right now, or null if it may. */
  private suppressionFor(
    rule: Rule,
    now: number,
  ): { reason: "cooldown"; remaining: number } | { reason: "once-per-service" } | null {
    const last = this.lastFiredAt.get(rule.id);
    if (last !== undefined && rule.cooldownSec > 0) {
      const remaining = Math.ceil((last + rule.cooldownSec * 1000 - now) / 1000);
      if (remaining > 0) return { reason: "cooldown", remaining };
    }
    if (rule.oncePerService) {
      const key = this.serviceKey();
      if (key && this.firedForService.get(rule.id) === key) return { reason: "once-per-service" };
    }
    return null;
  }

  private async runAction(
    rule: Rule,
    why: string,
    caller?: string,
  ): Promise<{ ok: boolean; detail: string; outcome: RunOutcome }> {
    const { result, known } = await runAction(rule.action.id, rule.action.params, { simulate: this.settings.simulate });
    const outcome: RunOutcome = !result.ok ? "failed" : this.settings.simulate ? "simulated" : "fired";
    // An id nothing registers has no run to report on, so its line is the bare refusal.
    this.log(rule, outcome, known ? `${result.detail} (${why})` : result.detail, caller);
    return { ...result, outcome };
  }

  private log(
    rule: Rule,
    outcome: Parameters<typeof automationLog.add>[0]["outcome"],
    detail: string,
    caller?: string,
  ): void {
    const kept = automationLog.add({
      at: new Date().toISOString(),
      ruleId: rule.id,
      ruleName: rule.name,
      triggerId: rule.trigger.id,
      actionId: rule.action.id,
      outcome,
      detail,
      ...(caller ? { caller } : {}),
    });
    // A rule that FAILED is the one automation outcome that belongs in the server
    // log as well. Everything the engine does is recorded — but only in its own
    // store, read only by /automation, so an action that errored was invisible
    // from /log, which is the page you are on when you are working out why the
    // building is not doing what it should. Fires, simulations and suppressions
    // stay out: in a normal service there are dozens of them and they would bury
    // the failure this line exists to surface.
    //
    // Both halves go through scrub(): the rule name is typed by the operator into
    // an HTTP body and the detail carries whatever a device or provider said back,
    // so a newline in either forges a log line on a LAN-visible page.
    if (outcome === "failed") {
      console.warn(`[automation] rule "${scrub(rule.name)}" failed: ${scrub(detail)}`);
    }
    // Mirror into the raw layer, but only while a service is being recorded — the
    // archive is per-service, and a rule firing on a Tuesday belongs to no service.
    // The open SPL record is the authority on which occurrence that is.
    const rec = splRecorder.getCurrent();
    if (rec && !rec.endedAt) {
      sampleArchive.recordEvent(
        { serviceKey: rec.serviceKey, serviceDate: rec.serviceDate },
        "automation",
        outcome,
        `${kept.ruleName}: ${kept.detail}`,
      );
    }
  }

  private conditionCtx(): ConditionCtx {
    const live = stageController.getLastLive();
    const state = stageController.getState();
    const integrations: Record<string, string> = {};
    let pcoConfigured = false;
    for (const s of integrationManager.getStates()) {
      integrations[s.id] = s.connection;
      if (s.id === "planning-center") pcoConfigured = s.configured === true;
    }
    // Read ONCE. Two getLatest() calls could straddle a poll and hand the
    // conditions a `connected` from one snapshot and layers from the next.
    const pvp = pvpService.getLatest();
    return {
      pcoLive: live
        ? {
            mode: live.mode,
            // Not marked stale: a reading kept through failed Planning Center
            // reads still counts, so "no service is live" stays closed through
            // an outage that starts mid-service rather than letting teardown in.
            running: serviceRunning(live),
            serviceTimeId: live.serviceTimeId ?? null,
            // The countdown's start (live-service-gate.ts countdownStartMs): the
            // target first, which pre-roll items above the SERVICE START header
            // put before the service time. Only a countdown has one.
            startsAtMs: countdownStartMs(live),
          }
        : null,
      pcoConfigured,
      serviceTypeId: state.serviceTypeId ?? null,
      integrations,
      obsRecording: obsService.getLatest().recording === true,
      reaperRecording: reaperService.getLatest().recording === true,
      // null, not [], when PVP has never connected. An empty workspace and an
      // integration that is switched off look identical as a list, and "the
      // workspace has nothing on screen" must not hold for a machine we have
      // never spoken to.
      pvpLayers: pvp.connected ? pvp.layers : null,
      resiStreaming: resiService.getLatest().live === true,
      youtubeStreaming: youtubeService.getLatest().live === true,
      baptismPhase: baptismTimerService.getState()?.phase ?? null,
    };
  }

  /** The service occurrence oncePerService counts by (see serviceOccurrence).
   *  Prefers what the bus just carried; falls back to the controller when no
   *  pco:live has flowed yet. */
  private serviceKey(): string | null {
    return serviceOccurrence(this.liveFromBus ?? stageController.getLastLive());
  }

  /**
   * Does any armed, enabled rule read this channel?
   *
   * Answered for services that skip broadcasting when no browser is watching:
   * this engine listens in-process, so it is demand the SSE subscriber check
   * cannot see. Recomputed per call rather than cached — rules are edited at
   * runtime, and a cache would leave a newly-created rule dark until a restart.
   */
  wantsChannel(channel: string): boolean {
    if (this.settings.disarmed) return false;
    return this.rules.some(
      (rule) => rule.enabled && AUTOMATION_TRIGGERS[rule.trigger.id]?.channel === channel,
    );
  }

  /**
   * Does any armed, enabled rule carry this condition?
   *
   * Conditions never touch the bus — conditionCtx() PULLS each one from its
   * service's latest snapshot when a rule fires — so wantsChannel cannot see
   * them. A condition reading a throttled poll is demand on that poll all the
   * same: "REAPER is recording" qualifying a rule while REAPER polls at its idle
   * cadence answers from a snapshot seconds old.
   */
  wantsCondition(conditionId: string): boolean {
    if (this.settings.disarmed) return false;
    return this.rules.some(
      (rule) => rule.enabled && rule.conditions.some((c) => c.id === conditionId),
    );
  }

  /**
   * Does any cue pair read its state from this app source?
   *
   * A pair bound to `app:reaper.recording` is answered from REAPER's transport
   * poll, which falls to IDLE_POLL_MS when no browser is watching — so a Home
   * Assistant switch on an unattended booth machine read a snapshot up to five
   * seconds old, which is exactly the window a repeat call arrives in.
   *
   * NOT gated on `disarmed`, unlike the two above. Disarming stops rules
   * FIRING; `GET /api/cues/states` and the manifest still answer, and a switch
   * in Home Assistant reporting a five-second-old state because the engine is
   * disarmed would be a second, invisible consequence of the panic switch.
   */
  wantsAppStateSource(id: AppStateSourceId): boolean {
    const ref = appStateRef(id);
    // WITH the built-ins, exactly as every other cue reader is. A built-in
    // switch is a bound pair nobody had to save, so an install with no stored
    // rules at all still has Home Assistant reading `app:reaper.recording` —
    // and asking `this.rules` there is a switch answering from a five-second-old
    // snapshot on the unattended booth machine this demand exists for.
    return boundCuePairs(this.rulesWithBuiltins()).some((pair) => pair.binding?.variable === ref);
  }

  /**
   * Does any cue pair read its state from this app source FAMILY?
   *
   * The same question as above for a parameterised source, and it cannot be
   * asked the same way: `app:pvp.layer-hidden:Lyrics` is one of an unbounded set
   * of refs, so an exact-id match sees none of them and PVP polls at its idle
   * cadence for every switch bound to a layer. The demand is per FAMILY, not per
   * layer — a pair bound to any layer is demand on the whole PVP poll, which is
   * the one thing that poll produces.
   *
   * Not gated on `disarmed`, for the reason above.
   */
  wantsAppStateFamily(family: AppStateFamilyId): boolean {
    // WITH the built-ins, for the reason above: every ProVideoPlayer layer has
    // a shown and a muted switch nobody saved, and PVP at its idle cadence is
    // what they would read from.
    return boundCuePairs(this.rulesWithBuiltins()).some((pair) => {
      const parsed = parseAppStateRef(pair.binding?.variable ?? "");
      return parsed?.kind === "family" && parsed.family === family;
    });
  }
}

export const automationEngine = new AutomationEngine();

// Keep the channels this engine evaluates flowing even with no browser attached.
//
// Several producers skip work when nothing is watching — smaart-service dropped
// the push entirely, sensource and the streaming polls fell to their idle
// cadence, stage-controller skipped the whole device re-resolve — and all of them
// asked an SSE subscriber check, which cannot see this engine. The result was
// enabled rules that had simply never run, with no error anywhere.
//
// Derived from the trigger registry rather than written out per service, because
// the hand-written version covered four channels and missed slots:devices and
// prodcom:transcript. A new trigger on a new channel is now covered the moment it
// is registered; demand-gating.test.ts asserts that, exactly.
for (const channel of new Set(Object.values(AUTOMATION_TRIGGERS).map((t) => t.channel))) {
  // CALL_CHANNEL has no producer, by design — registering demand on it would
  // ask a service that does not exist to start working.
  if (channel === CALL_CHANNEL) continue;
  addChannelDemandSource(channel, () => automationEngine.wantsChannel(channel));
}

/**
 * Conditions, which arrive by pull rather than on the bus.
 *
 * conditionCtx() reads each one from its service's latest snapshot at the moment
 * a rule fires, so the trigger loop above cannot see the demand. A condition
 * needs its own registration even when its channel is ALSO a trigger channel:
 * the loop above covers the channels a rule TRIGGERS on, and a rule can
 * perfectly well trigger on PCO and merely ASK about a PVP layer. That rule
 * would read a snapshot at the idle cadence — which for PVP, whose whole point
 * is driving content from a rule on a booth appliance with no browser open, is
 * the case that matters most.
 *
 * Derived from the registry, exactly as the trigger loop is. This was a
 * hand-maintained table beside AUTOMATION_CONDITIONS, and deleting five of its
 * ten entries left the whole suite green — nothing anywhere tied a condition to
 * its channel. `ConditionDef.channel` is now required and nullable, so a new
 * condition cannot be written without answering the question.
 */
for (const [conditionId, def] of Object.entries(AUTOMATION_CONDITIONS)) {
  const { channel } = def;
  if (channel === null) continue;
  addChannelDemandSource(channel, () => automationEngine.wantsCondition(conditionId));
}

/**
 * App state sources, which arrive by pull as conditions do.
 *
 * A pair bound to `app:reaper.recording` reads REAPER's latest snapshot rather
 * than the bus, so neither loop above can see it — and REAPER polls at its idle
 * cadence with no browser attached, which is the whole case a cue on a booth
 * machine is for. Derived from the registry, so a second source is covered the
 * moment it is added there.
 */
for (const [id, def] of APP_STATE_SOURCES) {
  addChannelDemandSource(def.channel, () => automationEngine.wantsAppStateSource(id));
}

/**
 * The parameterised families, registered per FAMILY rather than per ref.
 *
 * There is no finite list of `app:pvp.layer-hidden:<name>` refs to walk, and
 * there does not need to be: every member of a family reads the same poll, so
 * one registration asking "is any pair bound to this family" is the whole
 * question. Derived from the registry, as the loop above is.
 */
for (const [family, def] of APP_STATE_FAMILIES) {
  addChannelDemandSource(def.channel, () => automationEngine.wantsAppStateFamily(family));
}
