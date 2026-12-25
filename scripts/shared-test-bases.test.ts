// A test starts from the shared bases (docs/contributing.md, "Shared test bases") and
// does not write a second one by hand.
//
// More than three hundred test files stood in for the network themselves, nearly
// all differently, and most answered a URL they never thought of with a quiet 200, so a
// wrong or missing route could not turn them red. Eighty-two wrote out a History record's
// identity, many of them cast past the type that would have named a missing field. About
// four hundred took the console over at the levels each had thought of, and a line at any
// other was seen by nobody. BASES below is one entry per base: what doing its job by hand
// looks like, the module to use instead, and the files that still do. A file not on the
// list fails, and so does a line no longer needed.
//
// It reads the syntax tree, so a comment or a string naming the shape neither trips it
// nor satisfies it. It follows a name declared as the global (`const g = globalThis as
// …`), not one handed to a function or read back off an object, it takes a
// provider given another name for one used by hand, and it does not see what is done in a
// helper that is not a *.test.ts.
//
// `byHand` only shrinks: delete a file's line when it moves to the base. Never add one.
// `exceptions` is for a file the base can never serve, with the reason.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";

import { REPO, scanSource } from "../main/services/fixtures/ast-scan.js";
import { isTestFile } from "./run-tests.js";

interface Base {
  name: string;
  /** What to use instead. */
  use: string;
  /** What every by-hand copy contains, so that a file without it is not parsed. */
  word: string | RegExp;
  /** Does this file do the base's job by hand? */
  byHandIn: (file: string, text: string) => boolean;
  byHand: string[];
  exceptions: Record<string, string>;
}

/** The expression inside casts, `!` and parentheses. */
function bare(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

const GLOBALS = ["global", "globalThis", "self", "window"];

/** The member a property or element access names: `X` of `a.X` and of `a["X"]`. */
const nameOf = (e: ts.Expression): string | undefined => (ts.isPropertyAccessExpression(e) ? e.name.text : ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : undefined);

/** Does an object literal give a value for `name`? */
const gives = (given: ts.Expression, name: string): boolean => ts.isObjectLiteralExpression(given) && given.properties.some((p) => p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name);

/** Does the file replace the global `name`: an assignment to it, `mock.method` or `property`,
 *  `Object.defineProperty` or `Object.assign`, on the global or a name declared as it?
 *  With `anyMember`, does it replace a member of the global, whichever, instead? */
function replacesGlobal(name: string, file: string, text: string, anyMember = false): boolean {
  const owners = new Set(anyMember ? [name] : GLOBALS);
  const isOwner = (e: ts.Expression | undefined): boolean => {
    const b = e && bare(e);
    if (b === undefined) return false;
    if (ts.isIdentifier(b)) return owners.has(b.text);
    // `globalThis.console` is console.
    if (!anyMember || nameOf(b) !== name) return false;
    const holder = bare((b as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression);
    return ts.isIdentifier(holder) && GLOBALS.includes(holder.text);
  };
  const isName = (e: ts.Node | undefined): boolean => anyMember || (e !== undefined && ts.isStringLiteralLike(e) && e.text === name);
  const isTarget = (e: ts.Expression): boolean => {
    const b = bare(e);
    return (ts.isPropertyAccessExpression(b) || ts.isElementAccessExpression(b)) && isOwner(b.expression) && (anyMember || nameOf(b) === name);
  };
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isOwner(node.initializer)) owners.add(node.name.text);
        if (ts.isBinaryExpression(node)) return node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isTarget(node.left);
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || !isOwner(node.arguments[0])) return false;
        const given = node.arguments[1];
        if (["defineProperty", "method", "property"].includes(node.expression.name.text)) return isName(given);
        if (node.expression.name.text !== "assign" || given === undefined) return false;
        return anyMember || gives(given, name);
      },
      text,
    ).length > 0
  );
}

/** The capture helpers older than recordConsole, each of which sees only the levels it is given. */
const CAPTURES = ["captureConsole", "captureConsoleDuring", "captureConsoleDuringAsync", "captureLeveledConsole"];

/** Does the file replace the console, or a method of it, or call an older capture of it? */
function recordsConsole(file: string, text: string): boolean {
  return replacesGlobal("console", file, text, true) || replacesGlobal("console", file, text) || CAPTURES.some((name) => callsHelper(name, file, text));
}

const IDENTITY = ["serviceKey", "serviceTypeId", "planId", "planTitle", "serviceDate"];
const RECORD_BUILDERS = ["attendanceRecord", "splRecord", "timelineRecord"];

/** Does the file write out a history record: an object literal naming every field that
 *  says which service it is? One handed to a builder as its overrides is not one. It does
 *  not see one put together from two literals, one with a field left out, or a baptism
 *  session, which has no such set of fields to know it by. */
function writesRecord(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (!ts.isObjectLiteralExpression(node)) return false;
        const call = node.parent;
        if (ts.isCallExpression(call) && ts.isIdentifier(call.expression) && RECORD_BUILDERS.includes(call.expression.text)) return false;
        const names = node.properties.map((p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : ""));
        return IDENTITY.every((field) => names.includes(field));
      },
      text,
    ).length > 0
  );
}

/** Does the file call the helper `name`? */
function callsHelper(name: string, file: string, text: string): boolean {
  return text.includes(name) && scanSource(file, (node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name, text).length > 0;
}

const PROVIDERS = new Set(["ConfirmHost", "HistoryShownProvider", "QueryClientProvider", "Toaster", "TooltipProvider"]);

/** The last part of a name: `X`, or the `X` of `a.b.X`. */
const lastName = (e: ts.Node): string => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "");

/** Does the file make a QueryClient, or use one of the app's providers: as a tag, or
 *  handed to createElement or a `wrapper`, or given another name? Importing one under its
 *  own name is not using it, and nor is a type. */
function wrapsByHand(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isNewExpression(node)) return lastName(node.expression) === "QueryClient";
        if (!ts.isIdentifier(node)) return false;
        const { parent } = node;
        if (ts.isImportSpecifier(parent) || ts.isBindingElement(parent)) {
          const typeOnly = ts.isImportSpecifier(parent) && (parent.isTypeOnly || parent.parent.parent.isTypeOnly);
          return !typeOnly && parent.propertyName === node && (node.text === "QueryClient" || PROVIDERS.has(node.text));
        }
        return PROVIDERS.has(node.text) && !ts.isTypeQueryNode(parent);
      },
      text,
    ).length > 0
  );
}

const MKDTEMP = /^mkdtemp(Disposable)?(Sync)?$/;
const DATA_DIR = "STAGE_UTILITY_DATA";

/** Does the file make a temporary folder: use mkdtemp or mkdtempSync, off any module,
 *  under any name, or handed to something else? Importing one under its own name is not
 *  using it, and nor is a stand-in's own member of that name. */
function makesFolder(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isElementAccessExpression(node)) return MKDTEMP.test(nameOf(node) ?? "");
        if (!ts.isIdentifier(node) || !MKDTEMP.test(node.text)) return false;
        const { parent } = node;
        if (ts.isImportSpecifier(parent) || ts.isBindingElement(parent)) return parent.propertyName === node;
        return !((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node);
      },
      text,
    ).length > 0
  );
}

/** Does the file set STAGE_UTILITY_DATA for its own process? In an environment handed to a
 *  child it is the child's, and taking it out is not setting it. */
function setsDataDir(file: string, text: string): boolean {
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isBinaryExpression(node)) return node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && nameOf(bare(node.left)) === DATA_DIR;
        if (!ts.isCallExpression(node)) return false;
        const [target, given] = node.arguments;
        if (target === undefined || given === undefined || nameOf(bare(target)) !== "env") return false;
        return gives(given, DATA_DIR) || (ts.isStringLiteralLike(given) && given.text === DATA_DIR);
      },
      text,
    ).length > 0
  );
}

const BASES: Base[] = [
  {
    name: "a history record",
    use: "the builders in main/services/fixtures/history-records.ts",
    word: "planTitle",
    byHandIn: writesRecord,
    byHand: [
      "main/services/archive/archive-hold-deadline.test.ts",
      "main/services/archive/archive-import-corrections.test.ts",
      "main/services/archive/archive-import-open.test.ts",
      "main/services/archive/archive-item-time-dropped.test.ts",
      "main/services/archive/archive-refusals.test.ts",
      "main/services/archive/rebuild-timeline.test.ts",
      "main/services/archive/rebuild.test.ts",
      "main/services/history-edit-failed-save.test.ts",
      "main/services/history-edit.test.ts",
      "main/services/history-export.test.ts",
      "main/services/history-item-times.test.ts",
      "main/services/history-rebuild-corrections.test.ts",
      "main/services/history-unreadable.test.ts",
      "main/services/merge-corrections-property.test.ts",
      "main/services/reconcile-records.test.ts",
      "main/services/reconcile-repair.test.ts",
      "main/services/recorders-early-item.test.ts",
      "main/services/routes/archive-import-refuses-edits.test.ts",
      "main/services/routes/baptism-lane-route.test.ts",
      "main/services/routes/history-item-times-route.test.ts",
      "main/services/routes/history-rebuild-route.test.ts",
      "renderer/app/shared-history-readonly.test.ts",
      "renderer/main/card-toggle-parity.test.tsx",
      "renderer/main/projected-end-widget.test.tsx",
      "renderer/main/service-pacing.test.ts",
      "renderer/main/use-service-timeline.test.ts",
      "renderer/settings/sections/attendance-large-record.test.tsx",
      "renderer/settings/sections/baptisms/session-chart.test.tsx",
      "renderer/settings/sections/history-arriving.test.tsx",
      "renderer/settings/sections/history-chart/history-chart-live.test.tsx",
      "renderer/settings/sections/history-chart/open-record-axis.test.tsx",
      "renderer/settings/sections/history-delete-navigation.test.tsx",
      "renderer/settings/sections/history-detail-reads.test.tsx",
      "renderer/settings/sections/history-edit-guards.test.tsx",
      "renderer/settings/sections/history-edit-times-zone.test.tsx",
      "renderer/settings/sections/history-item-time-edits.test.tsx",
      "renderer/settings/sections/history-list-live-pushes.test.tsx",
      "renderer/settings/sections/history-list-push-races.test.tsx",
      "renderer/settings/sections/history-list-rows.test.tsx",
      "renderer/settings/sections/history-merge-not-applied.test.tsx",
      "renderer/settings/sections/history-merge-stopped-notice.test.tsx",
      "renderer/settings/sections/history-rebuild-cap-e2e.test.tsx",
      "renderer/settings/sections/history-rebuild-from-raw.test.tsx",
      "renderer/settings/sections/history-refusal-reasons.test.tsx",
      "renderer/settings/sections/history-refusals-shown.test.tsx",
      "renderer/settings/sections/history-row-spl-reads.test.tsx",
      "renderer/settings/sections/history-sections-chart.test.tsx",
      "renderer/settings/sections/history-service-header.test.tsx",
      "renderer/settings/sections/history-service-page.test.tsx",
      "renderer/settings/sections/history-service-url.test.tsx",
      "renderer/settings/sections/history-shown.test.tsx",
      "renderer/settings/sections/history-sound-plot-page.test.tsx",
      "renderer/settings/sections/history-trends-metric.test.tsx",
      "renderer/settings/sections/sound-plot-card.test.tsx",
      "renderer/settings/sections/spl-history-rerun-rows.test.tsx",
      "renderer/settings/sections/spl-lane-planned.test.tsx",
      "renderer/settings/sections/spl-metric-toggle.test.tsx",
      "renderer/settings/sections/spl-series-live.test.tsx",
    ],
    exceptions: {},
  },
  {
    name: "the network",
    use: "fakeNetwork in main/services/fixtures/fake-network.ts",
    word: "fetch",
    // stubFetchWithLog is the older helper: a request it never thought of gets whatever
    // the test's catch-all says.
    byHandIn: (file, text) => replacesGlobal("fetch", file, text) || callsHelper("stubFetchWithLog", file, text),
    byHand: [
      "main/services/integration-test-switched-off.test.ts",
      "main/services/outage-once.test.ts",
      "main/services/parse-errors-quote-nothing.test.ts",
      "main/services/pco-account.test.ts",
      "main/services/pco-api-version.test.ts",
      "main/services/pco-attachment-cache.test.ts",
      "main/services/pco-attachment-open.test.ts",
      "main/services/pco-calendar-service.test.ts",
      "main/services/pco-client-seams.test.ts",
      "main/services/pco-fetch-timeout.test.ts",
      "main/services/pco-http-leftovers.test.ts",
      "main/services/pco-link-safety.test.ts",
      "main/services/pco-live-dto.test.ts",
      "main/services/pco-live-length.test.ts",
      "main/services/pco-rate-headroom.test.ts",
      "main/services/pco-read-cache-behaviour.test.ts",
      "main/services/pco-window-ttl.test.ts",
      "main/services/photo-cache-cap.test.ts",
      "main/services/photo-cache.test.ts",
      "main/services/pinned-fetch.test.ts",
      "main/services/propresenter-row.test.ts",
      "main/services/pvp-service.test.ts",
      "main/services/resi-encoder-names.test.ts",
      "main/services/resi-start-time.test.ts",
      "main/services/routes/baptism-lane-route.test.ts",
      "main/services/routes/integration-streaming.test.ts",
      "main/services/routes/pco-attachment-link.test.ts",
      "main/services/routes/pco-id-routes.test.ts",
      "main/services/routes/photo-proxy-route.test.ts",
      "main/services/routes/proxy-failure-log.test.ts",
      "main/services/routes/scores-favourites-route.test.ts",
      "main/services/routes/servicecue-note-categories-failure.test.ts",
      "main/services/routes/update-release-notes-route.test.ts",
      "main/services/routes/youtube-connect-routes.test.ts",
      "main/services/safespace-client.test.ts",
      "main/services/scores-midnight.test.ts",
      "main/services/scores-test-reads-saved.test.ts",
      "main/services/sensource-attendance-cadence.test.ts",
      "main/services/sensource-day-aggregates.test.ts",
      "main/services/sensource-poll-cadence.test.ts",
      "main/services/sensource-reconfigure-mid-poll.test.ts",
      "main/services/sensource-safespace.test.ts",
      "main/services/servicecue-publisher-pco.test.ts",
      "main/services/servicecue-publisher.test.ts",
      "main/services/stale-read-host-change.test.ts",
      "main/services/youtube-free-fields.test.ts",
      "main/services/youtube-oauth-request.test.ts",
      "renderer/app/advanced-tab-routes.test.tsx",
      "renderer/app/bar-editor.test.tsx",
      "renderer/app/console-null-object.test.tsx",
      "renderer/app/console-route.test.tsx",
      "renderer/app/console-sidebar-list.test.tsx",
      "renderer/app/home/attention/attention-card.test.tsx",
      "renderer/app/home/attention/use-note-categories.test.tsx",
      "renderer/app/home/card-actions.test.tsx",
      "renderer/app/home/cards-unknown-state.test.tsx",
      "renderer/app/home/expanded/expandable-tile.test.tsx",
      "renderer/app/home/home-near-start.test.tsx",
      "renderer/app/home/open-history-keeps-chrome.test.tsx",
      "renderer/app/home/readiness-card-budget.test.tsx",
      "renderer/app/home/recent-services-reads.test.tsx",
      "renderer/app/home/spl-card-metric.test.tsx",
      "renderer/app/live-wiring-pco-connect.test.tsx",
      "renderer/app/live-wiring-update-done.test.tsx",
      "renderer/app/messages-route.test.tsx",
      "renderer/app/mic-slots/leave-guard.test.tsx",
      "renderer/app/mic-slots/mic-slots-page.test.tsx",
      "renderer/app/rail-screens-count.test.tsx",
      "renderer/app/screens/screen-device-output.test.tsx",
      "renderer/app/screens/screens-found-banner.test.tsx",
      "renderer/app/screens/screens-groups-path.test.tsx",
      "renderer/app/screens/screens-output-wiring.test.tsx",
      "renderer/app/screens/screens-panel-wiring.test.tsx",
      "renderer/app/screens/unclaimed-screens-outputs.test.tsx",
      "renderer/app/screens/unclaimed-screens-scan.test.tsx",
      "renderer/app/screens/use-devices.test.tsx",
      "renderer/app/shared-history-readonly.test.ts",
      "renderer/app/shell-update-notices.test.tsx",
      "renderer/app/sidebar-rail.test.tsx",
      "renderer/app/update-notice-dismiss.test.tsx",
      "renderer/app/video-feeds/feed-transfer-panels.test.tsx",
      "renderer/app/video-feeds/video-feeds-route.test.tsx",
      "renderer/app/video-feeds/video-probe-subscription.test.tsx",
      "renderer/app/view-surface-handler.test.tsx",
      "renderer/components/caption-colors-panel.test.tsx",
      "renderer/components/companion-browser.test.tsx",
      "renderer/components/editable-icon.test.tsx",
      "renderer/components/integration-dialog-dismiss.test.tsx",
      "renderer/components/integration-repeater-panels.test.tsx",
      "renderer/components/integration-target-panels-drift.test.tsx",
      "renderer/components/integration-target-panels.test.tsx",
      "renderer/components/integrations-panel-refresh.test.tsx",
      "renderer/components/leave-guard.test.tsx",
      "renderer/components/osc-targets-panel.test.tsx",
      "renderer/components/sensource-zone-toggle.test.tsx",
      "renderer/components/target-name-fields.test.tsx",
      "renderer/components/ui/color-field-in-dialog.test.tsx",
      "renderer/components/ui/color-field-opacity-aria.test.tsx",
      "renderer/components/ui/color-field-placement.test.tsx",
      "renderer/components/ui/color-field-single.test.tsx",
      "renderer/components/ui/use-saved-colors.test.tsx",
      "renderer/components/wireless-connections-panel.test.tsx",
      "renderer/components/youtube-connect-row.test.tsx",
      "renderer/editor/inspector-folded-rows.test.tsx",
      "renderer/editor/inspector-gates-its-hooks.test.tsx",
      "renderer/editor/inspector-live-label.test.tsx",
      "renderer/editor/inspector-names.test.tsx",
      "renderer/editor/inspector-reads.test.tsx",
      "renderer/editor/layout-editor-group-write-fails.test.tsx",
      "renderer/editor/layout-editor-late-history.test.tsx",
      "renderer/editor/layout-editor-names.test.tsx",
      "renderer/editor/layout-editor-save-undo.test.tsx",
      "renderer/editor/layout-editor-saved-groups.test.tsx",
      "renderer/editor/layout-editor-shelf.test.tsx",
      "renderer/editor/layout-editor-timer.test.tsx",
      "renderer/editor/layout-editor-tree-edits.test.tsx",
      "renderer/editor/lyrics-inspector.test.tsx",
      "renderer/editor/osc-inspector.test.tsx",
      "renderer/editor/slots-grid-board.test.tsx",
      "renderer/editor/streaming-inspector.test.tsx",
      "renderer/editor/timer-inspector.test.tsx",
      "renderer/editor/video-inspector.test.tsx",
      "renderer/lib/api-channels.test.ts",
      "renderer/lib/api-client-errors.test.ts",
      "renderer/lib/api-subscribe-order.test.ts",
      "renderer/lib/apply-favicon.test.ts",
      "renderer/lib/companion-buttons.test.ts",
      "renderer/lib/fetch-within.test.ts",
      "renderer/lib/live-refresh.test.ts",
      "renderer/lib/optimistic.test.ts",
      "renderer/lib/page-leave.test.ts",
      "renderer/lib/poll-transport.test.ts",
      "renderer/lib/public-live.test.ts",
      "renderer/lib/public-mode-api.test.ts",
      "renderer/lib/servicecue-publish-paths.test.ts",
      "renderer/lib/shared-reads-worker.test.ts",
      "renderer/lib/shared-reads.test.ts",
      "renderer/lib/sse-frame-and-pagehide.test.ts",
      "renderer/lib/sse-shared-worker.test.ts",
      "renderer/lib/sse-subscribe.test.ts",
      "renderer/lib/sse-worker-recovery.test.ts",
      "renderer/lib/use-failed-reads.test.tsx",
      "renderer/lib/use-history-lists.test.tsx",
      "renderer/main/attendance-spl-hooks.test.tsx",
      "renderer/main/calendar-clock.test.tsx",
      "renderer/main/calendar-view.test.tsx",
      "renderer/main/card-toggle-parity.test.tsx",
      "renderer/main/charger-battery-live.test.tsx",
      "renderer/main/charger-battery-object.test.tsx",
      "renderer/main/checklist-object.test.tsx",
      "renderer/main/dashboard-view-slides.test.tsx",
      "renderer/main/display-clock.test.tsx",
      "renderer/main/display-presence-wiring.test.tsx",
      "renderer/main/embedded-view.test.tsx",
      "renderer/main/expand-overlay.test.tsx",
      "renderer/main/home-card-clickable.test.tsx",
      "renderer/main/home-scores-pin.test.tsx",
      "renderer/main/layout-data-reads.test.tsx",
      "renderer/main/layout-letterbox-photo.test.tsx",
      "renderer/main/layout-photo-follows-scale.test.tsx",
      "renderer/main/lyrics-live-data.test.tsx",
      "renderer/main/message-composer-object.test.tsx",
      "renderer/main/messages-object.test.tsx",
      "renderer/main/no-resize-observer.test.tsx",
      "renderer/main/notes-object.test.tsx",
      "renderer/main/patch-view.test.tsx",
      "renderer/main/people-graph-recorded-reads.test.tsx",
      "renderer/main/plan-attachment-retry.test.tsx",
      "renderer/main/screen-embed.test.tsx",
      "renderer/main/servicecue-all-columns.test.tsx",
      "renderer/main/servicecue-back.test.tsx",
      "renderer/main/servicecue-ground.test.tsx",
      "renderer/main/servicecue-index-live.test.tsx",
      "renderer/main/servicecue-index-reads.test.tsx",
      "renderer/main/servicecue-index-view.test.tsx",
      "renderer/main/servicecue-layout-links.test.tsx",
      "renderer/main/servicecue-plan-switcher.test.tsx",
      "renderer/main/servicecue-plan-view-layout-url.test.tsx",
      "renderer/main/servicecue-plan-view-reads.test.tsx",
      "renderer/main/servicecue-view-live-lists.test.tsx",
      "renderer/main/servicecue-view-plan-switch.test.tsx",
      "renderer/main/servicecue-view-reads.test.tsx",
      "renderer/main/servicecue-view-text-size.test.tsx",
      "renderer/main/servicecue-zone.test.tsx",
      "renderer/main/stage-view-boundary.test.tsx",
      "renderer/main/stage-view-messages.test.tsx",
      "renderer/main/stage-view-paths.test.tsx",
      "renderer/main/stage-view-presence.test.tsx",
      "renderer/main/stage-view-preview-live.test.tsx",
      "renderer/main/stage-view-script-text.test.tsx",
      "renderer/main/stageplots-plan.test.tsx",
      "renderer/main/stageplots-view.test.tsx",
      "renderer/main/timer-config.test.ts",
      "renderer/main/timer-live-data.test.tsx",
      "renderer/main/use-cue-live-race.test.tsx",
      "renderer/main/use-messages-state.test.tsx",
      "renderer/main/use-plan-checklist.test.tsx",
      "renderer/main/use-service-timeline.test.ts",
      "renderer/main/use-stage-state.test.tsx",
      "renderer/main/use-status-channel.test.tsx",
      "renderer/main/use-wireless-telemetry.test.tsx",
      "renderer/main/video/listen-control.test.tsx",
      "renderer/main/video/listen-meter.test.ts",
      "renderer/main/video/use-video-session.test.ts",
      "renderer/main/video/video-object.test.tsx",
      "renderer/main/video/whep-client.test.ts",
      "renderer/main/wall-clock-hour-cycle.test.tsx",
      "renderer/main/wall-status-unknown.test.tsx",
      "renderer/public/landing-public.test.tsx",
      "renderer/public/public-viewer.test.tsx",
      "renderer/public/stageplots-public.test.tsx",
      "renderer/reset-client-caches.test.tsx",
      "renderer/settings/panels/scores-favourites-load.test.tsx",
      "renderer/settings/panels/scores-favourites-race.test.tsx",
      "renderer/settings/sections/advanced-backup-panels.test.tsx",
      "renderer/settings/sections/advanced-lock-reads.test.tsx",
      "renderer/settings/sections/advanced-search-tab.test.tsx",
      "renderer/settings/sections/advanced-section-ids.test.tsx",
      "renderer/settings/sections/advanced-section-writes.test.tsx",
      "renderer/settings/sections/advanced-timezone.test.tsx",
      "renderer/settings/sections/advanced-update-restart.test.tsx",
      "renderer/settings/sections/automation-rows-characterisation.test.tsx",
      "renderer/settings/sections/automation-run-button.test.tsx",
      "renderer/settings/sections/baptisms/header-copy-report.test.tsx",
      "renderer/settings/sections/baptisms/header.test.tsx",
      "renderer/settings/sections/baptisms/history-session-chart.test.tsx",
      "renderer/settings/sections/baptisms/session-chart.test.tsx",
      "renderer/settings/sections/baptisms/timer-card.test.tsx",
      "renderer/settings/sections/baptisms/toggle-failure-toast.test.tsx",
      "renderer/settings/sections/baptisms/use-service-live.test.ts",
      "renderer/settings/sections/branding-section.test.tsx",
      "renderer/settings/sections/calendar-sources.test.tsx",
      "renderer/settings/sections/checklist-sources.test.tsx",
      "renderer/settings/sections/config-snapshot-download.test.tsx",
      "renderer/settings/sections/config-snapshot-restore-id.test.tsx",
      "renderer/settings/sections/copy-failure.test.tsx",
      "renderer/settings/sections/data-archive-panel.test.tsx",
      "renderer/settings/sections/data-archive-request.test.ts",
      "renderer/settings/sections/export-plan-dialog.test.tsx",
      "renderer/settings/sections/history-arriving.test.tsx",
      "renderer/settings/sections/history-chart/open-record-axis.test.tsx",
      "renderer/settings/sections/history-delete-navigation.test.tsx",
      "renderer/settings/sections/history-detail-reads.test.tsx",
      "renderer/settings/sections/history-edit-guards.test.tsx",
      "renderer/settings/sections/history-edit-times-zone.test.tsx",
      "renderer/settings/sections/history-item-time-edits.test.tsx",
      "renderer/settings/sections/history-list-live-pushes.test.tsx",
      "renderer/settings/sections/history-list-push-races.test.tsx",
      "renderer/settings/sections/history-list-rows.test.tsx",
      "renderer/settings/sections/history-merge-not-applied.test.tsx",
      "renderer/settings/sections/history-merge-stopped-notice.test.tsx",
      "renderer/settings/sections/history-milestones-reads.test.tsx",
      "renderer/settings/sections/history-rebuild-from-raw.test.tsx",
      "renderer/settings/sections/history-refusal-reasons.test.tsx",
      "renderer/settings/sections/history-refusals-shown.test.tsx",
      "renderer/settings/sections/history-row-spl-reads.test.tsx",
      "renderer/settings/sections/history-sections-chart.test.tsx",
      "renderer/settings/sections/history-service-page.test.tsx",
      "renderer/settings/sections/history-service-url.test.tsx",
      "renderer/settings/sections/history-shown.test.tsx",
      "renderer/settings/sections/history-sound-plot-page.test.tsx",
      "renderer/settings/sections/history-trends-metric.test.tsx",
      "renderer/settings/sections/history-trends/trends-card.test.tsx",
      "renderer/settings/sections/history-trends/trends-touch-menu.test.tsx",
      "renderer/settings/sections/host-names-card.test.tsx",
      "renderer/settings/sections/icon-key.test.tsx",
      "renderer/settings/sections/import-layout.test.tsx",
      "renderer/settings/sections/lazy-preview-stable.test.tsx",
      "renderer/settings/sections/messages-section.test.tsx",
      "renderer/settings/sections/new-cue-dialog.test.tsx",
      "renderer/settings/sections/new-server-id-button.test.tsx",
      "renderer/settings/sections/output-card-menu.test.tsx",
      "renderer/settings/sections/output-groups-chips.test.tsx",
      "renderer/settings/sections/outputs-section.test.tsx",
      "renderer/settings/sections/patch-editor.test.tsx",
      "renderer/settings/sections/patch-section.test.tsx",
      "renderer/settings/sections/patch-weekly.test.tsx",
      "renderer/settings/sections/plan-switcher.test.tsx",
      "renderer/settings/sections/rule-editor-dialog.test.tsx",
      "renderer/settings/sections/screen-settings-panel.test.tsx",
      "renderer/settings/sections/server-id-field.test.tsx",
      "renderer/settings/sections/servicecue-deploy-section.test.tsx",
      "renderer/settings/sections/servicecue-landing-types.test.tsx",
      "renderer/settings/sections/servicecue-layout-names.test.tsx",
      "renderer/settings/sections/servicecue-layout-saves.test.tsx",
      "renderer/settings/sections/servicecue-public-link.test.tsx",
      "renderer/settings/sections/servicecue-section-preview.test.tsx",
      "renderer/settings/sections/servicecue-section-reads.test.tsx",
      "renderer/settings/sections/slots-preview-target.test.tsx",
      "renderer/settings/sections/spl-series-live.test.tsx",
      "renderer/settings/sections/stageplots-backgrounds-card.test.tsx",
      "renderer/settings/sections/stageplots-edit.test.tsx",
      "renderer/settings/sections/stageplots-publish-card.test.tsx",
      "renderer/settings/sections/update-lock-affordance.test.tsx",
      "renderer/settings/sections/update-lock-read.test.tsx",
      "renderer/settings/sections/view-detail-columns.test.tsx",
      "renderer/settings/sections/view-detail-writes.test.tsx",
      "renderer/settings/sections/whats-new.test.tsx",
      "scripts/docs-screenshots/docs-screenshots.test.ts",
      "scripts/verified-tree.test.ts",
    ],
    exceptions: {},
  },
  {
    name: "the app's providers",
    use: "appProviders in renderer/test-fixtures/app-providers.tsx",
    word: /QueryClient|ConfirmHost|HistoryShownProvider|Toaster|TooltipProvider/,
    byHandIn: wrapsByHand,
    byHand: [
      "renderer/app/advanced-tab-routes.test.tsx",
      "renderer/app/automation-tab-routes.test.tsx",
      "renderer/app/bar-editor.test.tsx",
      "renderer/app/console-null-object.test.tsx",
      "renderer/app/console-route.test.tsx",
      "renderer/app/console-sidebar-list.test.tsx",
      "renderer/app/home/button-press-sheet.test.tsx",
      "renderer/app/home/home-route-drag.test.tsx",
      "renderer/app/home/home-route-press.test.tsx",
      "renderer/app/home/home-route-saves.test.tsx",
      "renderer/app/messages-route.test.tsx",
      "renderer/app/mic-slots/board-dialogs.test.tsx",
      "renderer/app/mic-slots/leave-guard.test.tsx",
      "renderer/app/mic-slots/mic-slots-page.test.tsx",
      "renderer/app/rail-host-names-count.test.tsx",
      "renderer/app/rail-screens-count.test.tsx",
      "renderer/app/screens/screen-device-output.test.tsx",
      "renderer/app/screens/screens-found-banner.test.tsx",
      "renderer/app/screens/screens-groups-path.test.tsx",
      "renderer/app/screens/screens-output-wiring.test.tsx",
      "renderer/app/screens/screens-panel-wiring.test.tsx",
      "renderer/app/shared-history-readonly.test.ts",
      "renderer/app/shell-update-notices.test.tsx",
      "renderer/app/sidebar-rail.test.tsx",
      "renderer/app/stage-state-reply-after-push.test.tsx",
      "renderer/app/video-feeds/video-feeds-route.test.tsx",
      "renderer/components/caption-colors-panel.test.tsx",
      "renderer/components/companion-browser.test.tsx",
      "renderer/components/connection-badge.test.tsx",
      "renderer/components/editable-icon.test.tsx",
      "renderer/components/history-calendar-keys.test.tsx",
      "renderer/components/history-calendar-shade.test.tsx",
      "renderer/components/integration-repeater-panels.test.tsx",
      "renderer/components/integration-target-panels-drift.test.tsx",
      "renderer/components/integration-target-panels.test.tsx",
      "renderer/components/integrations-panel-saves.test.tsx",
      "renderer/components/leave-guard.test.tsx",
      "renderer/components/osc-targets-panel.test.tsx",
      "renderer/components/target-name-fields.test.tsx",
      "renderer/components/ui/color-field-in-dialog.test.tsx",
      "renderer/components/ui/color-field-opacity-aria.test.tsx",
      "renderer/components/ui/color-field-placement.test.tsx",
      "renderer/components/ui/color-field-single.test.tsx",
      "renderer/components/ui/split-view-pinned.test.tsx",
      "renderer/components/ui/state-attribute-styling.test.tsx",
      "renderer/components/ui/use-saved-colors.test.tsx",
      "renderer/components/youtube-connect-row.test.tsx",
      "renderer/editor/action-pane-page-leave.test.tsx",
      "renderer/editor/button-inspector.test.tsx",
      "renderer/editor/editor-canvas-contrast.test.tsx",
      "renderer/editor/embedded-view-rows.test.tsx",
      "renderer/editor/inspector-folded-rows.test.tsx",
      "renderer/editor/inspector-gates-its-hooks.test.tsx",
      "renderer/editor/inspector-live-label.test.tsx",
      "renderer/editor/inspector-names.test.tsx",
      "renderer/editor/inspector-reads.test.tsx",
      "renderer/editor/layout-editor-button-save.test.tsx",
      "renderer/editor/layout-editor-group-write-fails.test.tsx",
      "renderer/editor/layout-editor-late-history.test.tsx",
      "renderer/editor/layout-editor-names.test.tsx",
      "renderer/editor/layout-editor-save-undo.test.tsx",
      "renderer/editor/layout-editor-saved-groups.test.tsx",
      "renderer/editor/layout-editor-shelf.test.tsx",
      "renderer/editor/layout-editor-timer.test.tsx",
      "renderer/editor/layout-editor-tree-edits.test.tsx",
      "renderer/editor/lyrics-inspector.test.tsx",
      "renderer/editor/pvp-now-inspector.test.tsx",
      "renderer/editor/slots-grid-board.test.tsx",
      "renderer/editor/streaming-inspector.test.tsx",
      "renderer/editor/timer-inspector.test.tsx",
      "renderer/editor/video-inspector.test.tsx",
      "renderer/main/baptism-operator-armed.test.tsx",
      "renderer/main/baptism-operator-sessions-load.test.tsx",
      "renderer/main/baptism-operator-sessions-order.test.tsx",
      "renderer/main/button-label.test.tsx",
      "renderer/main/controls-send-only-when-live.test.tsx",
      "renderer/main/display-clock.test.tsx",
      "renderer/main/display-presence-wiring.test.tsx",
      "renderer/main/embedded-view.test.tsx",
      "renderer/main/expand-overlay.test.tsx",
      "renderer/main/lyrics-live-data.test.tsx",
      "renderer/main/people-graph-recorded-reads.test.tsx",
      "renderer/main/plan-attachment-retry.test.tsx",
      "renderer/main/quiet-states.test.ts",
      "renderer/main/screen-embed.test.tsx",
      "renderer/main/servicecue-all-columns.test.tsx",
      "renderer/main/servicecue-back.test.tsx",
      "renderer/main/servicecue-ground.test.tsx",
      "renderer/main/servicecue-index-live.test.tsx",
      "renderer/main/servicecue-index-reads.test.tsx",
      "renderer/main/servicecue-index-view.test.tsx",
      "renderer/main/servicecue-layout-links.test.tsx",
      "renderer/main/servicecue-plan-nav-scroll.test.tsx",
      "renderer/main/servicecue-plan-switcher.test.tsx",
      "renderer/main/servicecue-plan-view-layout-url.test.tsx",
      "renderer/main/servicecue-plan-view-reads.test.tsx",
      "renderer/main/servicecue-text-size-control.test.tsx",
      "renderer/main/servicecue-view-live-lists.test.tsx",
      "renderer/main/servicecue-view-plan-switch.test.tsx",
      "renderer/main/servicecue-view-reads.test.tsx",
      "renderer/main/servicecue-view-text-size.test.tsx",
      "renderer/main/servicecue-zone.test.tsx",
      "renderer/main/stage-view-boundary.test.tsx",
      "renderer/main/stage-view-paths.test.tsx",
      "renderer/main/stage-view-presence.test.tsx",
      "renderer/main/stage-view-preview-live.test.tsx",
      "renderer/main/stage-view-script-text.test.tsx",
      "renderer/main/stageplots-plan.test.tsx",
      "renderer/main/stageplots-view.test.tsx",
      "renderer/main/status-tile-size.test.tsx",
      "renderer/main/timer-live-data.test.tsx",
      "renderer/main/wall-clock-hour-cycle.test.tsx",
      "renderer/main/wall-status-unknown.test.tsx",
      "renderer/public/public-viewer.test.tsx",
      "renderer/settings/panels/scores-favourites-load.test.tsx",
      "renderer/settings/sections/advanced-backup-panels.test.tsx",
      "renderer/settings/sections/advanced-lock-reads.test.tsx",
      "renderer/settings/sections/advanced-public-link-tab.test.tsx",
      "renderer/settings/sections/advanced-search-tab.test.tsx",
      "renderer/settings/sections/advanced-section-writes.test.tsx",
      "renderer/settings/sections/advanced-timezone.test.tsx",
      "renderer/settings/sections/advanced-update-restart.test.tsx",
      "renderer/settings/sections/automation-activity-log.test.tsx",
      "renderer/settings/sections/automation-commands-tab.test.tsx",
      "renderer/settings/sections/automation-multi-enum-field.test.tsx",
      "renderer/settings/sections/automation-needs-setup-badge.test.tsx",
      "renderer/settings/sections/automation-option-sources-stale.test.tsx",
      "renderer/settings/sections/automation-osc-target-field.test.tsx",
      "renderer/settings/sections/automation-owned-and-used.test.tsx",
      "renderer/settings/sections/automation-pair-row.test.tsx",
      "renderer/settings/sections/automation-propresenter-macro-field.test.tsx",
      "renderer/settings/sections/automation-rows-characterisation.test.tsx",
      "renderer/settings/sections/automation-rule-row.test.tsx",
      "renderer/settings/sections/automation-run-button.test.tsx",
      "renderer/settings/sections/automation-search.test.tsx",
      "renderer/settings/sections/automation-service-guard.test.tsx",
      "renderer/settings/sections/automation-settings-failure.test.tsx",
      "renderer/settings/sections/automation-unread.test.tsx",
      "renderer/settings/sections/automation-usage-reread.test.tsx",
      "renderer/settings/sections/baptisms/header-copy-report.test.tsx",
      "renderer/settings/sections/baptisms/header-live-e2e.test.tsx",
      "renderer/settings/sections/baptisms/header.test.tsx",
      "renderer/settings/sections/baptisms/past-sessions.test.tsx",
      "renderer/settings/sections/baptisms/timer-card.test.tsx",
      "renderer/settings/sections/baptisms/toggle-failure-toast.test.tsx",
      "renderer/settings/sections/branding-colour-page-leave.test.tsx",
      "renderer/settings/sections/branding-section.test.tsx",
      "renderer/settings/sections/checklist-sources.test.tsx",
      "renderer/settings/sections/command-wording.test.tsx",
      "renderer/settings/sections/companion-cue-access.test.tsx",
      "renderer/settings/sections/companion-import.test.tsx",
      "renderer/settings/sections/companion-press-fields.test.tsx",
      "renderer/settings/sections/companion-token-guards.test.tsx",
      "renderer/settings/sections/companion-unread.test.tsx",
      "renderer/settings/sections/config-snapshot-download.test.tsx",
      "renderer/settings/sections/config-snapshot-restore-id.test.tsx",
      "renderer/settings/sections/cue-access-download.test.tsx",
      "renderer/settings/sections/cue-app-state.test.tsx",
      "renderer/settings/sections/cue-former-names.test.tsx",
      "renderer/settings/sections/cue-pair-state.test.tsx",
      "renderer/settings/sections/data-archive-panel.test.tsx",
      "renderer/settings/sections/export-plan-dialog.test.tsx",
      "renderer/settings/sections/history-arriving.test.tsx",
      "renderer/settings/sections/history-delete-navigation.test.tsx",
      "renderer/settings/sections/history-detail-reads.test.tsx",
      "renderer/settings/sections/history-edit-guards.test.tsx",
      "renderer/settings/sections/history-edit-times-zone.test.tsx",
      "renderer/settings/sections/history-item-time-edits.test.tsx",
      "renderer/settings/sections/history-list-live-pushes.test.tsx",
      "renderer/settings/sections/history-list-push-races.test.tsx",
      "renderer/settings/sections/history-list-rows.test.tsx",
      "renderer/settings/sections/history-merge-not-applied.test.tsx",
      "renderer/settings/sections/history-merge-stopped-notice.test.tsx",
      "renderer/settings/sections/history-milestones-reads.test.tsx",
      "renderer/settings/sections/history-rebuild-from-raw.test.tsx",
      "renderer/settings/sections/history-refusal-reasons.test.tsx",
      "renderer/settings/sections/history-refusals-shown.test.tsx",
      "renderer/settings/sections/history-row-spl-reads.test.tsx",
      "renderer/settings/sections/history-service-header.test.tsx",
      "renderer/settings/sections/history-service-page.test.tsx",
      "renderer/settings/sections/history-service-url.test.tsx",
      "renderer/settings/sections/history-shown.test.tsx",
      "renderer/settings/sections/history-sound-plot-page.test.tsx",
      "renderer/settings/sections/history-trends-metric.test.tsx",
      "renderer/settings/sections/history-trends/trends-card.test.tsx",
      "renderer/settings/sections/history-trends/trends-touch-menu.test.tsx",
      "renderer/settings/sections/host-names-card.test.tsx",
      "renderer/settings/sections/icon-key.test.tsx",
      "renderer/settings/sections/messages-section.test.tsx",
      "renderer/settings/sections/new-cue-dialog.test.tsx",
      "renderer/settings/sections/new-server-id-button.test.tsx",
      "renderer/settings/sections/new-view-dialog.test.tsx",
      "renderer/settings/sections/output-card-menu.test.tsx",
      "renderer/settings/sections/output-groups-chips.test.tsx",
      "renderer/settings/sections/outputs-section.test.tsx",
      "renderer/settings/sections/patch-import.test.tsx",
      "renderer/settings/sections/patch-section.test.tsx",
      "renderer/settings/sections/plan-section-export.test.tsx",
      "renderer/settings/sections/plan-section-toggles.test.tsx",
      "renderer/settings/sections/plan-switcher.test.tsx",
      "renderer/settings/sections/position-picker.test.tsx",
      "renderer/settings/sections/rule-conversion-editor.test.tsx",
      "renderer/settings/sections/rule-editor-dialog.test.tsx",
      "renderer/settings/sections/rule-editor-forced-off.test.tsx",
      "renderer/settings/sections/rule-rename-repoints.test.tsx",
      "renderer/settings/sections/screen-confirms-duplicate.test.tsx",
      "renderer/settings/sections/screen-settings-panel.test.tsx",
      "renderer/settings/sections/server-id-field.test.tsx",
      "renderer/settings/sections/servicecue-deploy-section.test.tsx",
      "renderer/settings/sections/servicecue-landing-types.test.tsx",
      "renderer/settings/sections/servicecue-layout-names.test.tsx",
      "renderer/settings/sections/servicecue-layout-saves.test.tsx",
      "renderer/settings/sections/servicecue-layouts-page.test.tsx",
      "renderer/settings/sections/servicecue-public-link.test.tsx",
      "renderer/settings/sections/servicecue-review-page.test.tsx",
      "renderer/settings/sections/servicecue-section-preview.test.tsx",
      "renderer/settings/sections/servicecue-section-reads.test.tsx",
      "renderer/settings/sections/slots-preview-target.test.tsx",
      "renderer/settings/sections/stageplots-backgrounds-card.test.tsx",
      "renderer/settings/sections/stageplots-edit.test.tsx",
      "renderer/settings/sections/stageplots-publish-card.test.tsx",
      "renderer/settings/sections/update-lock-affordance.test.tsx",
      "renderer/settings/sections/video-relay-ports.test.tsx",
      "renderer/settings/sections/view-detail-columns.test.tsx",
      "renderer/settings/sections/view-detail-writes.test.tsx",
      "renderer/settings/sections/whats-new.test.tsx",
    ],
    exceptions: {
      "renderer/components/ui/confirm-dialog.test.tsx": "the test of ConfirmHost itself",
      "renderer/components/ui/toast.test.tsx": "the test of the Toaster itself",
      "renderer/components/ui/tooltip.test.tsx": "about TooltipProvider itself, and what a Tooltip does without it",
      "renderer/lib/optimistic.test.ts": "about writes to a QueryClient, with no page and no DOM",
      "renderer/main/use-stage-state.test.tsx": "about handing the stage state from one client to another",
    },
  },
  {
    name: "the console record",
    use: "recordConsole in main/services/fixtures/console-record.ts",
    word: "console",
    byHandIn: recordsConsole,
    byHand: [
      "main/providers/wireless/meter-rate.test.ts",
      "main/providers/wireless/sennheiser-renew-and-wake.test.ts",
      "main/providers/wireless/shure-charger-quiet.test.ts",
      "main/providers/wireless/shure-close-keeps-error.test.ts",
      "main/providers/wireless/shure-heartbeat.test.ts",
      "main/providers/wireless/shure-receive-buffer.test.ts",
      "main/providers/wireless/spectera-stream-liveness.test.ts",
      "main/providers/wireless/wireless-failure-log.test.ts",
      "main/providers/wireless/wireless-reconnect-sequence.test.ts",
      "main/services/action-button-migration-unreadable.test.ts",
      "main/services/action-button-migration.test.ts",
      "main/services/action-invoke.test.ts",
      "main/services/app-paths-legacy.test.ts",
      "main/services/archive/archive-baptism-unreadable.test.ts",
      "main/services/archive/archive-bundle.test.ts",
      "main/services/archive/archive-hold-deadline.test.ts",
      "main/services/archive/archive-hold-import.test.ts",
      "main/services/archive/archive-hold-merge.test.ts",
      "main/services/archive/archive-import-corrections.test.ts",
      "main/services/archive/archive-import-open.test.ts",
      "main/services/archive/archive-item-time-dropped.test.ts",
      "main/services/archive/archive-merge-retry.test.ts",
      "main/services/archive/archive-open-records.test.ts",
      "main/services/archive/archive-refusals.test.ts",
      "main/services/archive/archive-scratch.test.ts",
      "main/services/archive/archive-spl-only.test.ts",
      "main/services/archive/archive-write-temp.test.ts",
      "main/services/archive/csv-appender.test.ts",
      "main/services/archive/rebuild-baptism-merge.test.ts",
      "main/services/archive/rebuild-timeline.test.ts",
      "main/services/archive/rebuild.test.ts",
      "main/services/archive/sample-archive-hold.test.ts",
      "main/services/attendance-mode-drop-into-ramp.test.ts",
      "main/services/attendance-recorder-ramp.test.ts",
      "main/services/attendance-resume-raw.test.ts",
      "main/services/attendance-taper-parked.test.ts",
      "main/services/automation-engine.test.ts",
      "main/services/automation-init-validates-cues.test.ts",
      "main/services/automation-rules-from-disk.test.ts",
      "main/services/background-timers-unref.test.ts",
      "main/services/backup-scheduler.test.ts",
      "main/services/baptism-autostart-silent.test.ts",
      "main/services/baptism-flush.test.ts",
      "main/services/baptism-save-error.test.ts",
      "main/services/baptism-store.test.ts",
      "main/services/baptism-timer-autostart-log.test.ts",
      "main/services/baptism-timer-raw.test.ts",
      "main/services/boards-boot.test.ts",
      "main/services/builtin-cues-manifest.test.ts",
      "main/services/builtin-cues.test.ts",
      "main/services/cache-maintenance-helper.test.ts",
      "main/services/cache-maintenance.test.ts",
      "main/services/cache-prune.test.ts",
      "main/services/calendar-broadcaster.test.ts",
      "main/services/channel-reports.test.ts",
      "main/services/checklist-ticks-cold.test.ts",
      "main/services/companion-api.test.ts",
      "main/services/companion-page-text.test.ts",
      "main/services/companion-reconcile-health.test.ts",
      "main/services/companion-state-probe.test.ts",
      "main/services/config-backup-bad-view.test.ts",
      "main/services/config-import-body.test.ts",
      "main/services/config-restore-bindings-race.test.ts",
      "main/services/config-restore-bounds.test.ts",
      "main/services/config-restore-checks.test.ts",
      "main/services/config-restore-clean.test.ts",
      "main/services/config-restore-server-id-route.test.ts",
      "main/services/config-snapshot-ceiling.test.ts",
      "main/services/config-snapshot-integrity.test.ts",
      "main/services/config-snapshot-routes-failure.test.ts",
      "main/services/config-snapshot-server-id.test.ts",
      "main/services/cue-hidden-from-home.test.ts",
      "main/services/cue-live.test.ts",
      "main/services/cue-states.test.ts",
      "main/services/data-store.test.ts",
      "main/services/device-credential-moves.test.ts",
      "main/services/device-manager-lifecycle.test.ts",
      "main/services/discovery-wiring.test.ts",
      "main/services/encryption.test.ts",
      "main/services/event-poll.test.ts",
      "main/services/event-stream-bounds.test.ts",
      "main/services/failed-collection-save.test.ts",
      "main/services/failed-setter-save.test.ts",
      "main/services/history-edit-failed-save.test.ts",
      "main/services/history-edit-open-record.test.ts",
      "main/services/history-edit.test.ts",
      "main/services/history-export-baptism-unreadable.test.ts",
      "main/services/history-export-undated-baptism.test.ts",
      "main/services/history-item-times.test.ts",
      "main/services/history-merge-baptism-session.test.ts",
      "main/services/history-merge-corrections.test.ts",
      "main/services/history-merge-outcome.test.ts",
      "main/services/history-milestone-label-rules.test.ts",
      "main/services/history-milestones-store.test.ts",
      "main/services/history-rebuild-corrections.test.ts",
      "main/services/history-unreadable.test.ts",
      "main/services/history-window-mode-drop.test.ts",
      "main/services/home-assistant-yaml.test.ts",
      "main/services/home-snoozes-load-not-a-list.test.ts",
      "main/services/home-snoozes-load.test.ts",
      "main/services/home-snoozes.test.ts",
      "main/services/host-names.test.ts",
      "main/services/integration-base.test.ts",
      "main/services/integration-credential-moves.test.ts",
      "main/services/integration-reconnect-sequence.test.ts",
      "main/services/integration-secret-fold.test.ts",
      "main/services/integration-settle.test.ts",
      "main/services/integration-test-switched-off.test.ts",
      "main/services/kept-entry-leak.test.ts",
      "main/services/keyed-record-store.test.ts",
      "main/services/kiosk-duplicate-check.test.ts",
      "main/services/kiosk-presence.test.ts",
      "main/services/kiosk-responder-duplicate.test.ts",
      "main/services/kiosk-responder-socket.test.ts",
      "main/services/kiosk-responder.test.ts",
      "main/services/layout-image-read-and-touch.test.ts",
      "main/services/layout-library-log.test.ts",
      "main/services/list-enabled-rows.test.ts",
      "main/services/live-poller-one-chain.test.ts",
      "main/services/log-injection.test.ts",
      "main/services/log-persist.test.ts",
      "main/services/machine-updates.test.ts",
      "main/services/mask-with-text-refused.test.ts",
      "main/services/merge-corrections-property.test.ts",
      "main/services/message-text-rules.test.ts",
      "main/services/messages-actions.test.ts",
      "main/services/messages-boot-heal.test.ts",
      "main/services/messages-service.test.ts",
      "main/services/messages-store.test.ts",
      "main/services/messaging-store-cap-file.test.ts",
      "main/services/messaging-store-file.test.ts",
      "main/services/messaging-store-keep-file.test.ts",
      "main/services/messaging-store-shape-file.test.ts",
      "main/services/new-server-id-route.test.ts",
      "main/services/obs-anchor-outage.test.ts",
      "main/services/obs-lifecycle.test.ts",
      "main/services/obs-service.test.ts",
      "main/services/one-button-server.test.ts",
      "main/services/osc-manager.test.ts",
      "main/services/outage-once.test.ts",
      "main/services/output-helper-download.test.ts",
      "main/services/output-patch-removed.test.ts",
      "main/services/output-reconnect.test.ts",
      "main/services/output-text-size.test.ts",
      "main/services/parse-errors-quote-nothing.test.ts",
      "main/services/patch-shape.test.ts",
      "main/services/patch-store-overlap.test.ts",
      "main/services/patch-store-unfollowed-bounded.test.ts",
      "main/services/pco-account.test.ts",
      "main/services/pco-api-error.test.ts",
      "main/services/pco-attachment-cache.test.ts",
      "main/services/pco-boot-order.test.ts",
      "main/services/pco-calendar-service.test.ts",
      "main/services/pco-client-seams.test.ts",
      "main/services/pco-failed-reads.test.ts",
      "main/services/pco-fetch-timeout.test.ts",
      "main/services/pco-live-length.test.ts",
      "main/services/pco-rate-headroom.test.ts",
      "main/services/pco-read-cache-behaviour.test.ts",
      "main/services/pco-retry-after.test.ts",
      "main/services/pco-rundown-recovery.test.ts",
      "main/services/pco-verify-queue-failure.test.ts",
      "main/services/person-directory.test.ts",
      "main/services/photo-cache-cap.test.ts",
      "main/services/photo-cache.test.ts",
      "main/services/pinned-fetch.test.ts",
      "main/services/preset-bad-entry.test.ts",
      "main/services/prodcom-backfill.test.ts",
      "main/services/prodcom-backoff.test.ts",
      "main/services/prodcom-boot.test.ts",
      "main/services/prodcom-connection-race.test.ts",
      "main/services/prodcom-line-age.test.ts",
      "main/services/prodcom-request-limits.test.ts",
      "main/services/prodcom-silent-websocket.test.ts",
      "main/services/prodcom-stale-partial.test.ts",
      "main/services/prodcom-test-key.test.ts",
      "main/services/prodcom-transport-invariants.test.ts",
      "main/services/prodcom-websocket.test.ts",
      "main/services/prodcom-ws-retry.test.ts",
      "main/services/propresenter-row.test.ts",
      "main/services/propresenter-stream.test.ts",
      "main/services/pvp-duplicate-layer-name.test.ts",
      "main/services/pvp-service.test.ts",
      "main/services/reconcile-records.test.ts",
      "main/services/reconcile-repair.test.ts",
      "main/services/recorder-merge-resume.test.ts",
      "main/services/recorders-early-item.test.ts",
      "main/services/recorders-parked-split.test.ts",
      "main/services/recorders-read-for.test.ts",
      "main/services/remote-server-failed-save-reply.test.ts",
      "main/services/remote-server-host-names.test.ts",
      "main/services/reply-error.test.ts",
      "main/services/resi-encoder-names.test.ts",
      "main/services/resi-poll.test.ts",
      "main/services/restore-credentials.test.ts",
      "main/services/roster-window-refresh.test.ts",
      "main/services/routes/archive-import-refuses-edits.test.ts",
      "main/services/routes/automation-propresenter-options.test.ts",
      "main/services/routes/automation-rule-name-route.test.ts",
      "main/services/routes/automation-rules-validation.test.ts",
      "main/services/routes/baptism-autostart-stored.test.ts",
      "main/services/routes/baptism-lane-hold.test.ts",
      "main/services/routes/baptism-rebuild-route.test.ts",
      "main/services/routes/board-integrity.test.ts",
      "main/services/routes/board-routes.test.ts",
      "main/services/routes/caption-channel-route.test.ts",
      "main/services/routes/cue-import-names.test.ts",
      "main/services/routes/cue-routes.test.ts",
      "main/services/routes/history-item-times-route.test.ts",
      "main/services/routes/history-rebuild-route.test.ts",
      "main/services/routes/home-routes.test.ts",
      "main/services/routes/kiosk-device-routes-unreadable.test.ts",
      "main/services/routes/kiosk-helper-download-route.test.ts",
      "main/services/routes/log-routes.test.ts",
      "main/services/routes/messages-replies-route.test.ts",
      "main/services/routes/messages-routes.test.ts",
      "main/services/routes/output-claim-route.test.ts",
      "main/services/routes/output-health-route.test.ts",
      "main/services/routes/output-token-rotation-route.test.ts",
      "main/services/routes/patch-save-follower-failure.test.ts",
      "main/services/routes/patch-save-stale.test.ts",
      "main/services/routes/patch-xlsx-parse-failure.test.ts",
      "main/services/routes/pco-id-routes.test.ts",
      "main/services/routes/pco-outage-status.test.ts",
      "main/services/routes/photo-proxy-route.test.ts",
      "main/services/routes/plan-routes.test.ts",
      "main/services/routes/preset-routes.test.ts",
      "main/services/routes/proxy-failure-log.test.ts",
      "main/services/routes/servicecue-config-shape.test.ts",
      "main/services/routes/servicecue-deploy-routes.test.ts",
      "main/services/routes/servicecue-layouts-shape.test.ts",
      "main/services/routes/servicecue-note-categories-failure.test.ts",
      "main/services/routes/servicecue-publish-routes.test.ts",
      "main/services/routes/servicecue-rundown-categories-failure.test.ts",
      "main/services/routes/stageplots-drafts-damaged.test.ts",
      "main/services/routes/stageplots-link-last-name.test.ts",
      "main/services/routes/stageplots-patch-route.test.ts",
      "main/services/routes/stageplots-routes.test.ts",
      "main/services/routes/team-positions-route.test.ts",
      "main/services/routes/update-lock-route.test.ts",
      "main/services/routes/update-release-notes-route.test.ts",
      "main/services/routes/video-proxy-listen.test.ts",
      "main/services/routes/video-proxy-routes.test.ts",
      "main/services/routes/video-routes.test.ts",
      "main/services/routes/video-transfer-routes.test.ts",
      "main/services/routes/youtube-connect-routes.test.ts",
      "main/services/saved-list.test.ts",
      "main/services/scores-favourites-load.test.ts",
      "main/services/screen-roles-boot.test.ts",
      "main/services/screen-roles-crash.test.ts",
      "main/services/screen-roles-interrupted.test.ts",
      "main/services/secret-migration-failure.test.ts",
      "main/services/secrets-damaged-plaintext.test.ts",
      "main/services/secrets-unreadable.test.ts",
      "main/services/secrets-wrong-key.test.ts",
      "main/services/secrets.test.ts",
      "main/services/sensource-attendance-cadence.test.ts",
      "main/services/sensource-day-aggregates.test.ts",
      "main/services/sensource-reconfigure-mid-poll.test.ts",
      "main/services/sensource-safespace.test.ts",
      "main/services/server-port.test.ts",
      "main/services/service-activity.test.ts",
      "main/services/service-recorder-opening-item.test.ts",
      "main/services/service-recorder-persist-retry.test.ts",
      "main/services/service-recorder-split-save.test.ts",
      "main/services/service-recorder.test.ts",
      "main/services/service-timeline-recorder.test.ts",
      "main/services/service-timeline-unreadable-start.test.ts",
      "main/services/service-window.test.ts",
      "main/services/servicecue-deployer.test.ts",
      "main/services/servicecue-layout-slugs.test.ts",
      "main/services/servicecue-layouts-migration-race.test.ts",
      "main/services/servicecue-layouts-migration-race2.test.ts",
      "main/services/servicecue-layouts-migration-race3.test.ts",
      "main/services/servicecue-layouts-migration-retry.test.ts",
      "main/services/servicecue-live-follows-plan.test.ts",
      "main/services/servicecue-migration.test.ts",
      "main/services/servicecue-publisher-pco.test.ts",
      "main/services/servicecue-restore-lines.test.ts",
      "main/services/servicecue-seed-log.test.ts",
      "main/services/settings-restore-check.test.ts",
      "main/services/shutdown.test.ts",
      "main/services/slot-presets-unreadable.test.ts",
      "main/services/slot-restore.test.ts",
      "main/services/slots-store-kept.test.ts",
      "main/services/smaart-lifecycle.test.ts",
      "main/services/smaart-protocol.test.ts",
      "main/services/spl-recorder-archive-close.test.ts",
      "main/services/stage-controller.allowed-ids-boot.test.ts",
      "main/services/stage-controller.failed-save.test.ts",
      "main/services/stage-controller.followed-pair.test.ts",
      "main/services/stage-controller.homebrew-restart.test.ts",
      "main/services/stage-controller.plan-interleavings.test.ts",
      "main/services/stage-controller.plan-outage.test.ts",
      "main/services/stage-controller.plan-select.test.ts",
      "main/services/stage-controller.prep-tags.test.ts",
      "main/services/stage-controller.refresh-calendar-cache.test.ts",
      "main/services/stage-controller.roster-plan-switch.test.ts",
      "main/services/stage-controller.rundown-default.test.ts",
      "main/services/stage-controller.scan-overtaken.test.ts",
      "main/services/stage-controller.service-times-known.test.ts",
      "main/services/stage-controller.slot-preview.test.ts",
      "main/services/stage-controller.slot-targets.test.ts",
      "main/services/stage-controller.surface.test.ts",
      "main/services/stage-controller.upcoming-cache.test.ts",
      "main/services/stageplots-files.test.ts",
      "main/services/stageplots-publish-instance.test.ts",
      "main/services/stageplots-publish.test.ts",
      "main/services/stageplots-restore-drive.test.ts",
      "main/services/stageplots-store.test.ts",
      "main/services/stale-read-host-change.test.ts",
      "main/services/static-files.test.ts",
      "main/services/store-file-adoption.test.ts",
      "main/services/store-keep-aside.test.ts",
      "main/services/target-list.test.ts",
      "main/services/timers.test.ts",
      "main/services/trends-prefs-load.test.ts",
      "main/services/trends-prefs.test.ts",
      "main/services/update-log.test.ts",
      "main/services/update/git-strategy.test.ts",
      "main/services/update/pinned-line-ends.test.ts",
      "main/services/update/relaunch.test.ts",
      "main/services/update/running-notes.test.ts",
      "main/services/updater-fail-closed.test.ts",
      "main/services/updater-install-kinds.test.ts",
      "main/services/updater-notice.test.ts",
      "main/services/updater-stall.test.ts",
      "main/services/updater-step-down.test.ts",
      "main/services/updater-tarball-git.test.ts",
      "main/services/updater-waits-for-release.test.ts",
      "main/services/video/acquire.test.ts",
      "main/services/video/ffmpeg-system.test.ts",
      "main/services/video/relay-lifecycle.test.ts",
      "main/services/video/supervisor.test.ts",
      "main/services/video/video-service-feed-secrets.test.ts",
      "main/services/video/video-service-lifetimes.test.ts",
      "main/services/video/video-service-listen.test.ts",
      "main/services/video/video-service-playback-health.test.ts",
      "main/services/video/video-service-probe.test.ts",
      "main/services/video/video-service-screens-cache.test.ts",
      "main/services/video/video-service.test.ts",
      "main/services/view-export-limits.test.ts",
      "main/services/view-import.test.ts",
      "main/services/view-layout-rev-load.test.ts",
      "main/services/view-role.test.ts",
      "main/services/wireless-test-connection.test.ts",
      "main/services/write-queue.test.ts",
      "main/services/youtube-connect.test.ts",
      "main/services/youtube-poll.test.ts",
      "publish/servicecue/src/build.test.ts",
      "publish/servicecue/src/handle.test.ts",
      "publish/servicecue/src/stageplots.test.ts",
      "renderer/app/home/home-route-saves.test.tsx",
      "renderer/app/live-wiring-pco-connect.test.tsx",
      "renderer/app/screens/kept-screens.test.tsx",
      "renderer/components/ui/error-boundary-view.test.tsx",
      "renderer/editor/messages-groups-picker.test.tsx",
      "renderer/lib/apply-favicon.test.ts",
      "renderer/lib/live-refresh.test.ts",
      "renderer/lib/public-live.test.ts",
      "renderer/lib/public-mode-api.test.ts",
      "renderer/lib/server-clock-line.test.ts",
      "renderer/lib/sse-frame-and-pagehide.test.ts",
      "renderer/lib/sse-shared-worker.test.ts",
      "renderer/lib/sse-worker-recovery.test.ts",
      "renderer/main/message-composer-object.test.tsx",
      "renderer/main/messages-object.test.tsx",
      "renderer/main/stage-view-messages.test.tsx",
      "renderer/main/use-message-groups.test.tsx",
      "renderer/main/use-messages-state.test.tsx",
      "renderer/main/video/listen-meter.test.ts",
      "renderer/main/video/use-video-session.test.ts",
      "renderer/main/video/video-object.test.tsx",
      "renderer/public/public-viewer.test.tsx",
      "renderer/public/stageplots-public.test.tsx",
      "renderer/settings/sections/baptisms/timer-card.test.tsx",
      "renderer/settings/sections/history-list-rows.test.tsx",
      "renderer/settings/sections/history-trends/trends-card.test.tsx",
      "renderer/settings/sections/import-layout.test.tsx",
      "renderer/settings/sections/lazy-preview-kept.test.tsx",
      "renderer/settings/sections/lazy-preview-stable.test.tsx",
      "renderer/settings/sections/rule-rename-repoints.test.tsx",
      "renderer/settings/sections/spl-history-rerun-rows.test.tsx",
      "renderer/settings/sections/stageplots-publish-card.test.tsx",
      "renderer/test-dom.test.ts",
    ],
    exceptions: {
      "main/services/fixtures/capture-console.test.ts": "the older helpers' own test, for as long as a file calls them",
      "main/services/fixtures/console-record.test.ts": "the base's own test: it puts a console of its own under the recorder",
    },
  },
  {
    name: "a temporary folder",
    use: "scratchDir in main/services/fixtures/scratch-dir.ts, or tempDataDir beside it for STAGE_UTILITY_DATA",
    word: /mkdtemp|STAGE_UTILITY_DATA/,
    byHandIn: (file, text) => makesFolder(file, text) || setsDataDir(file, text),
    byHand: [
      "main/services/app-paths-legacy.test.ts",
      "main/services/archive/archive-unreadable.test.ts",
      "main/services/backup-scheduler.test.ts",
      "main/services/boot-stored-shapes.test.ts",
      "main/services/data-store.test.ts",
      "main/services/fixtures/console-record.test.ts",
      "main/services/fixtures/fake-network.test.ts",
      "main/services/integration-start-failure.test.ts",
      "main/services/kept-entry-leak.test.ts",
      "main/services/log-persist.test.ts",
      "main/services/output-helper-download.test.ts",
      "main/services/patch-xlsx.test.ts",
      "main/services/restore-after-key-fix.test.ts",
      "main/services/routes/kiosk-helper-download-route.test.ts",
      "main/services/secrets-wrong-key.test.ts",
      "main/services/shutdown.test.ts",
      "main/services/update/homebrew-strategy.test.ts",
      "main/services/update/pinned-line-ends.test.ts",
      "main/services/update/relaunch.test.ts",
      "main/services/update/result-contract.test.ts",
      "main/services/update/spawn-cwd.test.ts",
      "main/services/update/tarball-strategy.test.ts",
      "main/services/updater-stall.test.ts",
      "main/services/updater-step-down.test.ts",
      "main/services/updater-waits-for-release.test.ts",
      "main/services/video/acquire.test.ts",
      "main/services/video/ffmpeg-system.test.ts",
      "scripts/affected-tests.test.ts",
      "scripts/beta-release-wait-workflow.test.ts",
      "scripts/build-inputs-cli.test.ts",
      "scripts/build-inputs.test.ts",
      "scripts/bundle-server.test.ts",
      "scripts/check-beta-only.test.ts",
      "scripts/check-commit-subjects.test.ts",
      "scripts/check-display-bundle.test.ts",
      "scripts/check-public-hygiene.test.ts",
      "scripts/ci-scope.test.ts",
      "scripts/codeql-workflow.test.ts",
      "scripts/commit-types.test.ts",
      "scripts/docs-screenshots/preload.test.ts",
      "scripts/docs-screenshots/run-guards.test.ts",
      "scripts/helper-macos-workflow.test.ts",
      "scripts/install-sh-service.test.ts",
      "scripts/installer-ffmpeg.test.ts",
      "scripts/installer-untried.test.ts",
      "scripts/is-main.test.ts",
      "scripts/kiosk-agent-binding.test.ts",
      "scripts/kiosk-image-workflow.test.ts",
      "scripts/kiosk-install-linux.test.ts",
      "scripts/kiosk-install-macos.test.ts",
      "scripts/kiosk-macos-launcher.test.ts",
      "scripts/kiosk-probe-cadence.test.ts",
      "scripts/kiosk-windows-update.test.ts",
      "scripts/lint-powershell.test.ts",
      "scripts/lint-shell.test.ts",
      "scripts/listen-measure.test.ts",
      "scripts/release-assets.test.ts",
      "scripts/release-latest.test.ts",
      "scripts/release-notes.test.ts",
      "scripts/release-signing-workflow.test.ts",
      "scripts/release-tag-commit-workflow.test.ts",
      "scripts/release-workflow-helper.test.ts",
      "scripts/runner-check-workflow.test.ts",
      "scripts/servicecue-bundle-deploy.test.ts",
      "scripts/servicecue-bundle-soft.test.ts",
      "scripts/servicecue-bundle-wrangler.test.ts",
      "scripts/servicecue-bundle.test.ts",
      "scripts/servicecue-deploy-script.test.ts",
      "scripts/servicecue-public-build.test.ts",
      "scripts/stage-native-modules.test.ts",
      "scripts/stage-upgrade.test.ts",
      "scripts/survival/lib.test.ts",
      "scripts/test-reads-dial.test.ts",
      "scripts/test-windows-acl.test.ts",
      "scripts/uninstall.test.ts",
      "scripts/update-homebrew-formula.test.ts",
      "scripts/update-scripts.test.ts",
      "scripts/verified-tree.test.ts",
      "scripts/verify-node-checksums.test.ts",
      "scripts/verify-release.test.ts",
    ],
    exceptions: {},
  },
];

function testFiles(dir: string): string[] {
  return readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testFiles(rel);
    return isTestFile(e.name) ? [rel] : [];
  });
}

/** What is wrong with `base`'s list, given the files that do its job by hand. */
function problems(base: Base, found: string[]): string[] {
  const listed = new Set([...base.byHand, ...Object.keys(base.exceptions)]);
  return [
    ...found.filter((f) => !listed.has(f)).map((f) => `${f} stands in for ${base.name} by hand: use ${base.use}`),
    ...[...listed].filter((f) => !found.includes(f)).map((f) => `${f} no longer stands in for ${base.name} by hand: delete its line from this test`),
  ];
}

describe("a test starts from the shared bases", () => {
  const files = ["main", "renderer", "scripts", "publish/servicecue/src"].flatMap(testFiles).map((file) => ({ file, text: readFileSync(path.join(REPO, file), "utf8") }));

  for (const base of BASES) {
    it(`${base.name}: no new copy by hand, and no line left for one that has gone`, () => {
      const found = files.filter(({ file, text }) => new RegExp(base.word).test(text) && base.byHandIn(file, text)).map((f) => f.file);
      assert.deepEqual(problems(base, found), []);
    });

    it(`${base.name}: the lists are sorted, one line per file, and every exception says why`, () => {
      assert.deepEqual(base.byHand, [...new Set(base.byHand)].sort());
      const excepted = Object.keys(base.exceptions);
      assert.deepEqual(excepted, [...excepted].sort());
      assert.deepEqual(excepted.filter((f) => base.byHand.includes(f) || base.exceptions[f] === ""), []);
    });
  }

  it("names the file and the base for a new copy, and says to delete a line that is not needed", () => {
    const base: Base = { name: "the clock", use: "fakeClock", word: "now", byHandIn: () => true, byHand: ["a.test.ts", "gone.test.ts"], exceptions: { "b.test.ts": "why" } };
    assert.deepEqual(problems(base, ["a.test.ts", "b.test.ts", "new.test.ts"]), [
      "new.test.ts stands in for the clock by hand: use fakeClock",
      "gone.test.ts no longer stands in for the clock by hand: delete its line from this test",
    ]);
  });
});

describe("recording the console by hand", () => {
  const records = (text: string) => recordsConsole("x.test.ts", text);

  for (const text of [
    "console.warn = () => {};",
    "console.log = console.info = grab;",
    "console[level] = (...args) => seen.push(args);",
    "(console as unknown as Record<string, unknown>).error = stub;",
    "globalThis.console.log = stub;",
    'globalThis["console"].log = stub;',
    "globalThis.console = quiet;",
    "const c = console; c.warn = stub;",
    "const c = globalThis.console; Object.assign(c, quiet);",
    "Object.assign(console, { log, warn });",
    "Object.assign(console, saved);",
    'Object.defineProperty(console, "error", { value: stub });',
    'Object.defineProperty(globalThis, "console", { value: quiet });',
    'mock.method(console, "warn", () => {});',
    't.mock.method(console, level, stub);',
    't.mock.property(console, "warn", stub);',
    'const lines = captureConsole(t, "warn");',
    "captureLeveledConsole(t);",
    'captureConsoleDuring(["warn"], () => run());',
    'await captureConsoleDuringAsync(["log"], run);',
  ]) {
    it(`is: ${text}`, () => assert.ok(records(text)));
  }

  for (const text of [
    "// console.warn = () => {};",
    "const child = 'console.log = stub; mock.method(console, \"log\", stub); captureConsole(t)';",
    'console.warn("x"); console[level](line);',
    "const { warn } = console; const real = console.log;",
    "if (console.log === real) {}",
    "consoleButtonDeps.log = stub; Object.assign(consoleButtonDeps, real);",
    'mock.method(logger, "warn", stub);',
    "holder.console.log = stub;",
    "const said = recordConsole(t); said.lines.length = 0;",
    'import { captureConsole } from "./capture-console.js";',
  ]) {
    it(`is not: ${text}`, () => assert.ok(!records(text)));
  }
});

describe("replacing fetch by hand", () => {
  const replaces = (text: string) => replacesGlobal("fetch", "x.test.ts", text);

  for (const text of [
    "globalThis.fetch = stub;",
    "(globalThis as unknown as { fetch: unknown }).fetch = async () => {};",
    'window["fetch"] = stub;',
    "const g = globalThis as unknown as Record<string, unknown>; g.fetch = stub;",
    "const g = globalThis; const h = g!; test('x', () => { h.fetch = stub; });",
    'mock.method(globalThis, "fetch", stub);',
    't.mock.method(globalThis as never, "fetch", stub);',
    'Object.defineProperty(globalThis, "fetch", { value: stub });',
    "Object.assign(globalThis, { fetch: stub });",
    't.mock.property(globalThis, "fetch", stub);',
    "(<any>globalThis).fetch = stub;",
  ]) {
    it(`is: ${text}`, () => assert.ok(replaces(text)));
  }

  for (const text of [
    "// globalThis.fetch = stub;",
    "const doc = 'globalThis.fetch = stub; mock.method(globalThis, \"fetch\", stub)';",
    "const real = globalThis.fetch;",
    "companionDeps.fetch = stub;",
    'mock.method(client, "fetch", stub);',
    "globalThis.fetched = 1; if (globalThis.fetch === real) {}",
    'fakeNetwork({ "GET /api/state": {} });',
  ]) {
    it(`is not: ${text}`, () => assert.ok(!replaces(text)));
  }
});

describe("making a temporary folder by hand", () => {
  const makes = (text: string) => makesFolder("x.test.ts", text) || setsDataDir("x.test.ts", text);

  for (const text of [
    'const dir = mkdtempSync(join(tmpdir(), "su-"));',
    'const dir = await fs.promises.mkdtemp("su-");',
    'const dir = fs["mkdtempSync"]("su-");',
    'import { mkdtempSync as folder } from "node:fs";',
    'const { mkdtemp: folder } = await import("node:fs/promises");',
    "const folder = promisify(fs.mkdtemp);",
    'using dir = fs.mkdtempDisposableSync("su-");',
    "process.env.STAGE_UTILITY_DATA = dir;",
    'process.env["STAGE_UTILITY_DATA"] ??= dir;',
    "const env = process.env; env.STAGE_UTILITY_DATA = dir;",
    "Object.assign(process.env, { STAGE_UTILITY_DATA: dir });",
    't.mock.property(process.env, "STAGE_UTILITY_DATA", dir);',
  ]) {
    it(`is: ${text}`, () => assert.ok(makes(text)));
  }

  for (const text of [
    '// mkdtempSync("su-"); process.env.STAGE_UTILITY_DATA = dir;',
    `const child = 'fs.mkdtempSync("su-"); process.env.STAGE_UTILITY_DATA = dir;';`,
    'import { mkdtempSync } from "node:fs";',
    "const stub = { mkdtemp: async () => dir };",
    "spawn(node, [script], { env: { ...process.env, STAGE_UTILITY_DATA: dir } });",
    "const file = join(process.env.STAGE_UTILITY_DATA!, 'views.json');",
    "delete process.env.STAGE_UTILITY_DATA;",
    "if (process.env.STAGE_UTILITY_DATA === dir) {}",
    "const dir = scratchDir(t); tempDataDir('x-');",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!makes(text)));
  }
});

describe("wrapping a page by hand", () => {
  const wraps = (text: string) => wrapsByHand("x.test.tsx", text);

  for (const text of [
    "const client = new QueryClient();",
    "const client = new rq.QueryClient({ defaultOptions: {} });",
    "render(<QueryClientProvider client={c}><Page /></QueryClientProvider>);",
    "render(<ui.TooltipProvider><Page /></ui.TooltipProvider>);",
    "React.createElement(TooltipProvider, null, React.createElement(Page));",
    "renderHook(useX, { wrapper: TooltipProvider });",
    "render(<><Page /><Toaster /></>);",
    'import { QueryClient as QC } from "@tanstack/react-query";',
    'const { QueryClientProvider: QCP } = await import("@tanstack/react-query");',
  ]) {
    it(`is: ${text}`, () => assert.ok(wraps(text)));
  }

  for (const text of [
    "// new QueryClient(); <TooltipProvider />",
    "const doc = '<QueryClientProvider client={new QueryClient()} />';",
    'const { QueryClient, TooltipProvider } = await import("./x.js");',
    'import { QueryClientProvider } from "@tanstack/react-query";',
    "let client: QueryClient; let p: typeof TooltipProvider;",
    'import type { QueryClient as Client } from "@tanstack/react-query";',
    "const { client, render } = await appProviders(); client().clear(); render(<Page />);",
    "render(<RouterContextProvider router={router}><Page /></RouterContextProvider>);",
  ]) {
    it(`is not: ${text}`, () => assert.ok(!wraps(text)));
  }
});

describe("writing out a history record by hand", () => {
  const whole = "serviceKey: k, serviceTypeId: null, planId: 'p', planTitle, serviceDate: d";

  for (const text of [
    `const r = { ${whole} };`,
    `const identity = (k: string) => ({ ${whole}, seriesTitle: null });`,
    `const r = { "serviceKey": k, "serviceTypeId": s, "planId": p, "planTitle": t, "serviceDate": d };`,
    `store.upsert({ ${whole}, items: [] } as never);`,
    `const r = splRecord({ ...{ ${whole} } });`,
  ]) {
    it(`is: ${text}`, () => assert.ok(writesRecord("x.test.ts", text)));
  }

  for (const text of [
    `// const r = { ${whole} };`,
    `const doc = "const r = { ${whole} };";`,
    `timelineRecord({ ${whole}, items: [] });`,
    "const r = { serviceKey: k, serviceTypeId: s, planId: p, serviceDate: d };",
    `const { serviceKey, serviceTypeId, planId, planTitle, serviceDate } = r;`,
    `interface R { serviceKey: string; serviceTypeId: string; planId: string; planTitle: string; serviceDate: string }`,
  ]) {
    it(`is not: ${text}`, () => assert.ok(!writesRecord("x.test.ts", text)));
  }
});
