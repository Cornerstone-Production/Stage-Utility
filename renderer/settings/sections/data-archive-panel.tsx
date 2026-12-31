// data-archive-panel.tsx — download / restore everything the app has recorded.
//
// Sits beside Config snapshots, which does the other half: that one restores how
// the app is set up, this one restores what it recorded. They are one click apart,
// so the wording carries the distinction the layout does not.
//
// Import is deliberately two steps. Choosing a file only inspects it and reports
// what would happen; the button appears after. A confirmation dialog would be
// dismissed unread, where "3 new, 41 already here" makes an archive from the wrong
// box obvious while it is still a click away. The one choice that destroys
// something, Replace mine, is the exception: it asks, and says what goes.

import { errorMessage } from "@main/services/errors";
import type { MergedFileKept, MergedFileRemoved } from "@main/services/archive/import-merges";
import { plural } from "@main/services/plural";
import { DownloadIcon, UploadIcon } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";

import {
  Button,
  ButtonGroup,
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
  confirm,
  toast,
} from "../../components/ui";
import { formatClock } from "../../lib/clock-format";
import { logFailure } from "../../lib/report-failure";
import { settingText } from "./advanced-settings";
import { postArchive } from "./data-archive-request";

interface ServiceMeta {
  serviceKey: string;
  serviceDate: string;
  label?: string | null;
}

/** What to do with a service that is here already but recorded differently.
 *  Keeping what this machine has is always the default. */
type Choice = "skip" | "merge" | "replace";

/** A service an import leaves out whole because its recording is open, a
 *  History merge of it has not finished, or one took it away here
 *  (LeftOutService in archive-bundle.ts): its baptism sessions with it, and for a
 *  taper, when it ended and when the count stops (ISO). */
type LeftOut = ServiceMeta & { newBaptismSessions?: number } & (
    | { reason: "recording" | "baptism" | "merging" }
    | { reason: "taper"; endedAt: string; countingUntil: string }
    /** `notHere`: its readings in the file that `into` lacks; null when not known. */
    | { reason: "merged"; into: Pick<ServiceMeta, "serviceKey" | "label">; notHere: number | null }
  );

type KeptFile = Pick<MergedFileKept, "serviceKey" | "label" | "twice" | "why">;

interface ImportPlan {
  newServices: ServiceMeta[];
  identicalServices: ServiceMeta[];
  differingServices: ServiceMeta[];
  /** Services the import would leave out: `inEveryMode` ones whatever the
   *  choice, the rest as wouldLeaveOut says. */
  openServices?: (LeftOut & { inEveryMode?: boolean })[];
  /** Identical services missing a raw file here, which an import brings in. */
  identicalMissingFiles?: number;
  /** Services here with readings that show twice, whose extra copies an import removes. */
  extraCopies?: number;
  newBaptismSessions: number;
}

/** What the import route answers: the services it touched, any raw sample
 *  file it could not write, and what became of their boot-close gaps. */
interface ImportOutcome {
  added: string[];
  merged: string[];
  replaced: string[];
  /** Identical services whose missing raw files it brought in. */
  filled?: string[];
  baptismSessionsAdded?: number;
  /** Left out whole, each with why. */
  leftOut?: LeftOut[];
  /** `stopped`: left out because the import stopped, not a failed write. */
  /** `keptHere`: the write failed over a file this machine had, which keeps its own copy. */
  rawFilesFailed?: { file: string; reason: string; stopped?: true; keptHere?: true }[];
  /** Files merged in here earlier that it removed: every reading in one is in `heldBy` too. */
  mergedFilesRemoved?: Pick<MergedFileRemoved, "serviceKey" | "label" | "heldBy">[];
  /** Files merged in here earlier that it kept; `twice`: how many of their rows may show twice, null when not known. */
  mergedFilesKept?: KeptFile[];
  /** Readers not told of rows written when the import let a folder go: the import is done, a page may be stale. */
  readersNotTold?: string[];
  /** The archive's item time corrections the import did not keep, and this machine's own it removed. */
  itemTimeEditsDropped?: { runs: string[] }[];
  ownItemTimeEditsDropped?: { runs: string[] }[];
  /** Why the check of corrections after the import closed a record could not finish, else null. */
  itemTimeEditsCheckFailed?: string | null;
  /** Services the stop left unwritten, records included: the retry redoes
   *  them whole, in the same mode. */
  stoppedServices?: string[];
  /** Records written as they came although their fields are not what the
   *  store keeps (archive-check.ts), each named on an [archive] log line. */
  recordsFlagged?: { file: string; key: string; reason: string }[];
  /** Imported services whose boot-close gap was repaired, and why the repair
   *  could not run or save (ImportResult in archive-bundle.ts). */
  gapsRepaired: string[];
  gapRepairFailed: string | null;
  /** Imported services holding sound-level readings and nothing History lists
   *  a service by. */
  splOnlyServices?: string[];
}

const CHOICES: { id: Choice; label: string; hint: string }[] = [
  {
    id: "skip",
    label: "Keep mine",
    hint: "Leave every one of them exactly as this machine recorded it. Nothing changes.",
  },
  {
    id: "merge",
    label: "Merge",
    hint: "Fill in what this machine is missing — items and samples it never recorded. Nothing it already has is changed.",
  },
  {
    id: "replace",
    label: "Replace mine",
    hint: "Discard this machine's version of each and take the archive's instead.",
  },
];

/** A glance at which services disagree, without a row each. At fifty the list is
 *  the noise, not the information — the dates that matter are the first few. */
function summarise(services: ServiceMeta[]): string {
  const shown = services.slice(0, 3).map((s) => (s.label ? `${s.serviceDate} (${s.label})` : s.serviceDate));
  const rest = services.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

/** Why, in plain words, after "Left out 1 service: " or "1 service would be
 *  left out: ", and when importing again brings it in. A taper is the one
 *  service the people count is still sampling, so it names its own times. */
function leftOutWhy(group: LeftOut[]): string {
  const one = group.length === 1;
  const first = group[0]!;
  switch (first.reason) {
    case "recording":
      return one
        ? "it is recording right now; import again after it ends."
        : "they are recording right now; import again after they end.";
    case "baptism":
      return one
        ? "a baptism session for it is in progress; import again after the session is finished."
        : "a baptism session for each is in progress; import again after the sessions are finished.";
    case "merging":
      return `${one ? "it is" : "they are"} in a merge that has not finished; finish it in History, then import again.`;
    case "taper": {
      const until = group.reduce((m, s) => (s.reason === "taper" && s.countingUntil > m ? s.countingUntil : m), "");
      return one
        ? `the service ended at ${formatClock(first.endedAt)} and is still counting attendance until ${formatClock(first.countingUntil)}; import again after that.`
        : `the services have ended and are still counting attendance until ${formatClock(until)}; import again after that.`;
    }
    case "merged": {
      const merged = group.filter((s) => s.reason === "merged");
      const { serviceKey, label } = merged[0]!.into;
      const into = merged.every((s) => s.into.serviceKey === serviceKey) ? `"${label ?? serviceKey}"` : "other services (the server log names each)";
      const known = merged.reduce((n, s) => n + (s.notHere ?? 0), 0);
      const them = one ? "it" : "them";
      let text = `${one ? "it was" : "they were"} merged into ${into} on this machine.`;
      if (known > 0) text += ` The archive holds ${plural(known, "reading")} of ${them} that ${known === 1 ? "is" : "are"} not here.`;
      if (merged.every((s) => s.notHere !== null)) return text;
      return text + (known > 0 ? " Whether it holds more is not known." : ` Whether the archive holds readings of ${them} that are not here is not known.`);
    }
  }
}

/** Whether this choice leaves the service out. One merged away here comes back only with a Replace, one that only differs is left alone by Keep mine. */
function wouldLeaveOut(o: LeftOut & { inEveryMode?: boolean }, choice: Choice): boolean {
  return o.inEveryMode || (o.reason === "merged" ? choice !== "replace" : choice !== "skip");
}

/** One sentence per reason, in a fixed order: "Left out 1 service: it is
 *  recording right now; import again after it ends." or, before the import,
 *  "1 service would be left out: …". */
function leftOutText(services: LeftOut[], when: "done" | "would"): string {
  return (["recording", "taper", "baptism", "merging", "merged"] as const)
    .map((reason) => {
      const group = services.filter((s) => s.reason === reason);
      if (group.length === 0) return "";
      const n = plural(group.length, "service");
      return when === "done" ? `Left out ${n}: ${leftOutWhy(group)}` : `${n} would be left out: ${leftOutWhy(group)}`;
    })
    .filter(Boolean)
    .join(" ");
}

/** The files merged in earlier that an import kept: into which services, and how many readings may show twice. */
function keptText(files: KeptFile[]): string {
  return Object.keys(KEPT_WHY)
    .map((why) => {
      const group = files.filter((f) => f.why === why);
      if (group.length === 0) return "";
      const known = group.reduce((n, f) => n + (f.twice ?? 0), 0);
      const twice = group.some((f) => f.twice === null) ? "Some readings" : known > 0 && plural(known, "reading");
      const [one, several] = KEPT_WHY[why as KeptFile["why"]];
      return (
        `Kept ${plural(group.length, "file")} of readings merged into ${serviceNames(group)} earlier: ` +
        `${group.length === 1 ? one : several}.${twice ? ` ${twice} may show twice.` : ""}`
      );
    })
    .filter(Boolean)
    .join(" ");
}

/** Why a merged-in file was kept, for one and for several. The server log names each file and has the detail. */
const KEPT_WHY: Record<KeptFile["why"], [one: string, several: string]> = {
  "own-rows": ["it also holds readings that the service it came from does not", "they also hold readings that the service they came from does not"],
  "one-copy": ["another file holds the same readings, and the service they came from has them only once", "they hold the same readings, and the service they came from has them only once"],
  "other-rows": ["its readings are in none of the services that came back", "their readings are in none of the services that came back"],
  "nowhere-else": ["its readings are nowhere else", "their readings are nowhere else"],
  unknown: ["the service it came from is not known, or is not here as this archive has it", "the service they came from is not known, or is not here as this archive has it"],
  failed: ["it could not be checked or removed; import this archive again", "they could not be checked or removed; import this archive again"],
};

/** `"Morning" and "Evening"`, each once. */
function serviceNames(services: { serviceKey: string; label: string | null }[]): string {
  return [...new Set(services.map((s) => `"${s.label ?? s.serviceKey}"`))].join(" and ");
}

export function DataArchivePanel() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{ file: File; plan: ImportPlan } | null>(null);
  const [choice, setChoice] = useState<Choice>("skip");
  const [busy, setBusy] = useState(false);

  function download() {
    window.location.assign("/api/archive/export");
  }

  async function onPick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    setBusy(true);
    setPending(null);
    try {
      const plan = await postArchive<ImportPlan>("/api/archive/inspect", await file.arrayBuffer(), {
        failure: "Could not read that archive.",
      });
      setPending({ file, plan });
      setChoice("skip"); // keeping what is here is always the default

    } catch (err) {
      toast.error(errorMessage(err));
      logFailure("archive", "read that archive", err);
    } finally {
      setBusy(false);
    }
  }

  async function runImport() {
    if (!pending) return;
    if (choice === "replace" && replacing.length > 0) {
      const n = replacing.length;
      const ok = await confirm({
        title: `Replace ${plural(n, "service")} on this machine?`,
        message:
          `This discards this machine's recorded copy of ${summarise(replacing)} ` +
          `(items and samples included) and takes the archive's instead. It cannot be undone.`,
        confirmLabel: "Replace",
        destructive: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const body = await postArchive<ImportOutcome>("/api/archive/import", await pending.file.arrayBuffer(), {
        headers: { "X-Archive-Mode": choice },
        failure: "Import failed.",
      });
      const copiesRemoved = body.mergedFilesRemoved ?? [];
      const mergedFiles = body.mergedFilesKept ?? [];
      const parts = [
        body.added.length > 0 && `added ${plural(body.added.length, "service")}`,
        body.merged.length > 0 && `merged ${body.merged.length}`,
        body.replaced.length > 0 && `replaced ${body.replaced.length}`,
        (body.filled?.length ?? 0) > 0 && `brought in the missing raw files of ${plural(body.filled!.length, "service")}`,
        (body.baptismSessionsAdded ?? 0) > 0 && `added ${plural(body.baptismSessionsAdded!, "baptism session")}`,
        copiesRemoved.length > 0 &&
          `removed ${plural(copiesRemoved.length, "file")} of extra copies from ${serviceNames(copiesRemoved)}, whose readings are still in ${serviceNames(copiesRemoved.map((f) => f.heldBy))}`,
        // Offered, and gone by the time the import looked.
        extraCopies > 0 && copiesRemoved.length === 0 && mergedFiles.length === 0 && "found no extra copies to remove",
      ].filter(Boolean);
      // A raw-file failure does not abort the import — the summary records are
      // already applied — but it must not read as a clean success either. On a
      // full card every raw write fails and the samples behind these services are
      // simply absent, which nothing else would ever tell the operator.
      const failed = (body.rawFilesFailed ?? []).filter((f) => !f.stopped);
      // A failed write over a file that was here: the two sentences below are
      // about such a file. One that was not here is missing, and the retry fills it.
      const kept = failed.some((f) => f.keptHere);
      // Left out because the disk was too slow and the import stopped: nothing
      // is wrong with the disk's space, and importing again brings them in.
      const stopped = (body.rawFilesFailed ?? []).length - failed.length;
      // A service the stop left unwritten is redone whole only by the mode
      // that chose it: under Keep mine, one that differs is not written at all.
      const stoppedServices = body.stoppedServices?.length ?? 0;
      const sameChoice =
        stoppedServices > 0 && choice !== "skip" ? ` and choose ${CHOICES.find((c) => c.id === choice)!.label} again` : "";
      const stopNote =
        stopped > 0
          ? ` ${plural(stopped, failed.length > 0 ? "other raw sample file" : "raw sample file")} ${stopped === 1 ? "was" : "were"} not imported` +
            (stoppedServices > 0 ? `, nor the records of ${plural(stoppedServices, "service")}` : "") +
            `: the disk was too slow to answer, so the import stopped. Nothing recorded was lost; import the archive again${sameChoice} to bring ` +
            `${stopped === 1 && stoppedServices === 0 ? "it" : "them"} in.`
          : "";
      // Said on every outcome: the readings are kept, but History lists a service
      // by its timeline or its attendance, so these would otherwise look lost.
      const splOnly = body.splOnlyServices?.length ?? 0;
      const splNote =
        splOnly > 0
          ? ` ${plural(splOnly, "service has", "services have")} only sound-level readings, so ${splOnly === 1 ? "it" : "they"} won't appear in History.`
          : "";
      // A service recording now was left out whole; importing again once it
      // has stopped brings it in. Said on every outcome, as the stop is.
      // Rows recorded meanwhile were written, but a page that shows them was not
      // told: said on every outcome, as the stop is.
      const notToldNote =
        (body.readersNotTold?.length ?? 0) > 0 ? " A page showing an imported service may be out of date until it is reloaded. The server log says which." : "";
      // Corrections the import did not keep: how many, and whose, and where
      // their times are. Said on every outcome, as the stop is.
      const count = (list?: { runs: string[] }[]) => (list ?? []).reduce((n, d) => n + d.runs.length, 0);
      const notApplied = count(body.itemTimeEditsDropped);
      const removed = count(body.ownItemTimeEditsDropped);
      const lost = [
        notApplied > 0 && `${plural(notApplied, "time correction")} in the archive ${notApplied === 1 ? "was" : "were"} not applied`,
        removed > 0 && `${plural(removed, "time correction")} on this machine no longer ${removed === 1 ? "fits" : "fit"} the imported record and ${removed === 1 ? "was" : "were"} removed`,
      ].filter(Boolean);
      const correctionsNote = lost.length
        ? ` ${lost.join(", and ")}; ${notApplied + removed === 1 ? "its" : "their"} times are in the server log.`
        : "";
      // The import finished, but a correction could not be checked once it had,
      // so it is stored as it came. Said on every outcome, as the stop is.
      const checkNote = body.itemTimeEditsCheckFailed
        ? " Its time corrections could not all be checked once the import finished, so they are kept as they came; the server log says which."
        : "";
      const leftOut = body.leftOut ?? [];
      const leftOutNote = (leftOut.length > 0 ? ` ${leftOutText(leftOut, "done")}` : "") + (mergedFiles.length > 0 ? ` ${keptText(mergedFiles)}` : "");
      if (failed.length > 0) {
        toast.error(
          `Import finished, but ${plural(failed.length, "raw sample file")} could not be written ` +
            `(${failed[0].reason}). The services are here; their samples are not. Check disk space, ` +
            `then import again — keep the file.` +
            // A replaced service's records now match the archive's, so a retry
            // takes it for identical and fills only what is missing: a file
            // this machine already had keeps its own copy.
            (kept && choice !== "merge" ? " A file this machine already had keeps its own copy; importing again brings in only the files missing here." : "") +
            // A merged service's records land merged; the file that failed
            // keeps this machine's rows, and a retry whose merged record equals
            // the archive's fills only missing files.
            (kept && choice === "merge"
              ? " A file that failed holds this machine's rows only: the archive's rows for it are still in the archive file, and Rebuild from raw for that service would drop them from its record."
              : "") +
            stopNote +
            (body.gapRepairFailed ? ` A length a crash left out could not be filled in either; it is tried again when the server next starts.` : "") +
            leftOutNote +
            splNote +
            notToldNote +
            correctionsNote +
            checkNote,
        );
      } else if (stopped > 0) {
        toast.error(
          `Import done${parts.length ? `: ${parts.join(", ")}` : ""}, but` +
            stopNote +
            (body.gapRepairFailed ? ` A length a crash left out could not be filled in either; it is tried again when the server next starts.` : "") +
            leftOutNote +
            splNote +
            notToldNote +
            correctionsNote +
            checkNote,
        );
      } else if (body.gapRepairFailed) {
        // The records landed; filling a length a crash left out in them did not.
        toast.error(
          `Import done${parts.length ? `: ${parts.join(", ")}` : ""}, but a length a crash left out in them ` +
            `could not be filled in (${body.gapRepairFailed}). It is tried again when the server next starts.` + leftOutNote + splNote + notToldNote + correctionsNote + checkNote,
        );
      } else if (body.recordsFlagged?.length) {
        toast.error(
          `Import done${parts.length ? `: ${parts.join(", ")}` : ""}. ${plural(body.recordsFlagged.length, "record")} ` +
            `in the file ${body.recordsFlagged.length === 1 ? "holds" : "hold"} a value this app does not expect and ` +
            `${body.recordsFlagged.length === 1 ? "was" : "were"} stored as ${body.recordsFlagged.length === 1 ? "it" : "they"} came ` +
            `(${body.recordsFlagged[0].key}: ${body.recordsFlagged[0].reason}). The server log names each one.` + leftOutNote + splNote + notToldNote + correctionsNote + checkNote,
        );
      } else if (leftOutNote || notToldNote || checkNote) {
        toast.error(`Import done${parts.length ? `: ${parts.join(", ")}` : ""}.` + leftOutNote + splNote + notToldNote + correctionsNote + checkNote);
      } else if (correctionsNote) {
        toast.info(`Import done${parts.length ? `: ${parts.join(", ")}` : ""}.` + splNote + correctionsNote);
      } else {
        toast.success(
          (parts.length === 0
            ? "Nothing changed — everything in that file was already here."
            : `Import done: ${parts.join(", ")}.`) + splNote,
        );
      }
      setPending(null);
      setChoice("skip");
    } catch (err) {
      toast.error(errorMessage(err));
      logFailure("archive", "import that archive", err);
    } finally {
      setBusy(false);
    }
  }

  const text = settingText("data-archive");
  // Not counted as added or changed.
  const open = pending?.plan.openServices ?? [];
  const isOpen = (s: ServiceMeta) => open.some((o) => o.serviceKey === s.serviceKey);
  const leftOutNow = open.filter((o) => wouldLeaveOut(o, choice));
  const fresh = pending?.plan.newServices.filter((s) => !leftOutNow.some((o) => o.serviceKey === s.serviceKey)).length ?? 0;
  const identical = pending?.plan.identicalServices.length ?? 0;
  const differing = pending?.plan.differingServices ?? [];
  const replacing = differing.filter((s) => !isOpen(s));
  const affected = choice === "skip" ? 0 : replacing.length;
  const newKeys = new Set(pending?.plan.newServices.map((s) => s.serviceKey));
  const missingFiles = pending?.plan.identicalMissingFiles ?? 0;
  const extraCopies = pending?.plan.extraCopies ?? 0;
  // A left-out service's sessions are left out with it.
  const sessionsAdded = (pending?.plan.newBaptismSessions ?? 0) - leftOutNow.reduce((n, o) => n + (o.newBaptismSessions ?? 0), 0);
  const willChange = fresh + affected + missingFiles + extraCopies + Math.max(0, sessionsAdded);

  return (
    <FieldSet flat data-setting-id="data-archive">
      <FieldGroup>
        <Field orientation="vertical">
          <FieldContent>
            <FieldLabel>{text.name}</FieldLabel>
            <FieldDescription>
              {text.description} Services recorded before this version kept only their summaries,
              so those carry no raw samples.
            </FieldDescription>
          </FieldContent>

          <div className="flex flex-wrap gap-2">
            <Button variant="filled" size="small" onClick={download} disabled={busy}>
              <DownloadIcon className="size-3.5 text-gray-9" /> Download archive
            </Button>
            <Button variant="filled" size="small" onClick={() => fileRef.current?.click()} disabled={busy}>
              <UploadIcon className="size-3.5 text-gray-9" /> Choose an archive
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="application/zip,.zip"
              className="hidden"
              onChange={onPick}
            />
          </div>

          {pending && (
            <div className="mt-2 flex flex-col gap-3 rounded-xl border border-gray-5 bg-gray-2 p-3">
              <span className="text-caption1 font-medium text-gray-12">{pending.file.name}</span>

              <span className="text-caption2 text-gray-9">
                {fresh > 0
                  ? `${plural(fresh, "service")} would be added.`
                  : newKeys.size === 0 && "No services in that file are new to this machine."}
                {identical > 0 && ` ${plural(identical, "service")} already here and unchanged.`}
                {missingFiles > 0 &&
                  ` ${plural(missingFiles, "service here is", "services here are")} missing raw files; importing brings them in.`}
                {extraCopies > 0 &&
                  ` An earlier import or merge may have left readings that show twice${extraCopies > 1 ? ` in ${extraCopies} recordings` : ""}. ` +
                    "Importing this file again removes the extra copies."}
                {sessionsAdded > 0 && ` ${plural(sessionsAdded, "baptism session")} would be added.`}
              </span>

              {leftOutNow.length > 0 && (
                <span className="text-caption2 text-amber-11">{leftOutText(leftOutNow, "would")}</span>
              )}

              {/* The only case worth a decision: here already, but the two copies
                  disagree. One choice covers all of them — a control per service is
                  unreadable the moment a year's worth disagrees, and picking
                  individually across fifty is not a thing anyone wants to do. */}
              {differing.length > 0 && (
                <div className="flex flex-col gap-2">
                  <span className="text-caption2 text-amber-11">
                    {plural(differing.length, "service")} here already but recorded differently in
                    that file.
                  </span>
                  <span className="text-caption2 text-gray-11">{summarise(differing)}</span>
                  <ButtonGroup className="self-start">
                    {CHOICES.map(({ id, label, hint }) => (
                      <Button
                        key={id}
                        variant={choice === id ? "accent" : "filled"}
                        size="small"
                        disabled={busy}
                        title={hint}
                        onClick={() => setChoice(id)}
                      >
                        {label}
                      </Button>
                    ))}
                  </ButtonGroup>
                  <span className="text-caption2 text-gray-9">
                    {CHOICES.find((c) => c.id === choice)?.hint}
                  </span>
                </div>
              )}

              <div className="flex gap-2">
                {willChange > 0 && (
                  <Button variant="accent" size="small" onClick={runImport} disabled={busy}>
                    {[
                      fresh > 0 && `Add ${fresh}`,
                      affected > 0 && `${choice === "merge" ? "merge" : "replace"} ${affected}`,
                      missingFiles > 0 && `fill in ${missingFiles}`,
                      extraCopies > 0 && "remove extra copies",
                      // After a count of services, the sessions name themselves; alone, they are added.
                      sessionsAdded > 0 && `${fresh > 0 || affected > 0 || missingFiles > 0 ? "" : "add "}${plural(sessionsAdded, "baptism session")}`,
                    ]
                      .filter(Boolean)
                      .join(", ")
                      .replace(/^./, (c) => c.toUpperCase())}
                  </Button>
                )}
                <Button variant="transparent" size="small" onClick={() => setPending(null)} disabled={busy}>
                  {willChange > 0 ? "Cancel" : "Close"}
                </Button>
              </div>
            </div>
          )}
        </Field>
      </FieldGroup>
    </FieldSet>
  );
}
