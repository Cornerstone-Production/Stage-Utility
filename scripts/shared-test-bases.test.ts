// A test starts from the shared bases (docs/contributing.md, "Shared test bases") and
// does not write a second one by hand.
//
// More than three hundred test files stood in for the network themselves, nearly
// all differently, and most answered a URL they never thought of with a quiet 200, so a
// wrong or missing route could not turn them red. Eighty-two wrote out a History record's
// identity, many of them cast past the type that would have named a missing field. BASES
// below is one entry per base: what doing its job by hand looks like, the module to use
// instead, and the files that still do. A file not on the list fails, and so does a line
// no longer needed.
//
// It reads the syntax tree, so a comment or a string naming the shape neither trips it
// nor satisfies it. It follows a name declared as the global (`const g = globalThis as
// …`), not one handed to a function or read back off an object, and it does not see a
// replacement made in a helper that is not a *.test.ts.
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
  /** Text every by-hand copy contains, so that a file without it is not parsed. */
  word: string;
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

/** Does the file replace the global `name`: an assignment to it, `mock.method` or `property`,
 *  `Object.defineProperty` or `Object.assign`, on the global or a name declared as it? */
function replacesGlobal(name: string, file: string, text: string): boolean {
  const globals = new Set(GLOBALS);
  const isGlobal = (e: ts.Expression | undefined): boolean => {
    const b = e && bare(e);
    return b !== undefined && ts.isIdentifier(b) && globals.has(b.text);
  };
  const isName = (e: ts.Node | undefined): boolean => e !== undefined && ts.isStringLiteralLike(e) && e.text === name;
  const isTarget = (e: ts.Expression): boolean => {
    const b = bare(e);
    if (ts.isPropertyAccessExpression(b)) return b.name.text === name && isGlobal(b.expression);
    return ts.isElementAccessExpression(b) && isName(b.argumentExpression) && isGlobal(b.expression);
  };
  return (
    scanSource(
      file,
      (node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isGlobal(node.initializer)) globals.add(node.name.text);
        if (ts.isBinaryExpression(node)) return node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isTarget(node.left);
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || !isGlobal(node.arguments[0])) return false;
        const given = node.arguments[1];
        if (["defineProperty", "method", "property"].includes(node.expression.name.text)) return isName(given);
        return node.expression.name.text === "assign" && given !== undefined && ts.isObjectLiteralExpression(given) && given.properties.some((p) => p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name);
      },
      text,
    ).length > 0
  );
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
      "renderer/app/automation-tab-routes.test.tsx",
      "renderer/app/bar-editor.test.tsx",
      "renderer/app/console-null-object.test.tsx",
      "renderer/app/console-route.test.tsx",
      "renderer/app/console-sidebar-list.test.tsx",
      "renderer/app/home/attention/attention-card.test.tsx",
      "renderer/app/home/attention/use-note-categories.test.tsx",
      "renderer/app/home/card-actions-wiring.test.tsx",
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
      "renderer/app/rail-host-names-count.test.tsx",
      "renderer/app/rail-screens-count.test.tsx",
      "renderer/app/screens/kept-screens.test.tsx",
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
      "renderer/app/stage-state-reply-after-push.test.tsx",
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
      "renderer/components/integrations-panel-saves.test.tsx",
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
      "renderer/editor/embedded-view-rows.test.tsx",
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
      "renderer/main/baptism-operator-armed.test.tsx",
      "renderer/main/baptism-operator-sessions-load.test.tsx",
      "renderer/main/baptism-operator-sessions-order.test.tsx",
      "renderer/main/baptism-triggers-panel.test.tsx",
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
      "renderer/settings/sections/automation-commands-tab.test.tsx",
      "renderer/settings/sections/automation-multi-enum-field.test.tsx",
      "renderer/settings/sections/automation-needs-setup-badge.test.tsx",
      "renderer/settings/sections/automation-option-sources-stale.test.tsx",
      "renderer/settings/sections/automation-osc-target-field.test.tsx",
      "renderer/settings/sections/automation-owned-and-used.test.tsx",
      "renderer/settings/sections/automation-pair-row.test.tsx",
      "renderer/settings/sections/automation-propresenter-macro-field.test.tsx",
      "renderer/settings/sections/automation-rows-characterisation.test.tsx",
      "renderer/settings/sections/automation-run-button.test.tsx",
      "renderer/settings/sections/automation-search.test.tsx",
      "renderer/settings/sections/automation-service-guard.test.tsx",
      "renderer/settings/sections/automation-settings-failure.test.tsx",
      "renderer/settings/sections/baptisms/header-copy-report.test.tsx",
      "renderer/settings/sections/baptisms/header-live-e2e.test.tsx",
      "renderer/settings/sections/baptisms/header.test.tsx",
      "renderer/settings/sections/baptisms/history-session-chart-hover.test.tsx",
      "renderer/settings/sections/baptisms/history-session-chart.test.tsx",
      "renderer/settings/sections/baptisms/session-chart-refetch.test.tsx",
      "renderer/settings/sections/baptisms/session-chart.test.tsx",
      "renderer/settings/sections/baptisms/timer-card.test.tsx",
      "renderer/settings/sections/baptisms/toggle-failure-toast.test.tsx",
      "renderer/settings/sections/baptisms/use-service-live.test.ts",
      "renderer/settings/sections/branding-colour-page-leave.test.tsx",
      "renderer/settings/sections/branding-section.test.tsx",
      "renderer/settings/sections/calendar-sources.test.tsx",
      "renderer/settings/sections/checklist-sources.test.tsx",
      "renderer/settings/sections/companion-cue-access.test.tsx",
      "renderer/settings/sections/companion-import.test.tsx",
      "renderer/settings/sections/companion-press-fields.test.tsx",
      "renderer/settings/sections/companion-token-guards.test.tsx",
      "renderer/settings/sections/config-snapshot-download.test.tsx",
      "renderer/settings/sections/config-snapshot-restore-id.test.tsx",
      "renderer/settings/sections/copy-failure.test.tsx",
      "renderer/settings/sections/cue-access-download.test.tsx",
      "renderer/settings/sections/cue-app-state.test.tsx",
      "renderer/settings/sections/cue-former-names.test.tsx",
      "renderer/settings/sections/cue-pair-state.test.tsx",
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
      "renderer/settings/sections/lazy-preview-kept.test.tsx",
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
      "renderer/settings/sections/plan-section-export.test.tsx",
      "renderer/settings/sections/plan-switcher.test.tsx",
      "renderer/settings/sections/rule-editor-dialog.test.tsx",
      "renderer/settings/sections/rule-editor-forced-off.test.tsx",
      "renderer/settings/sections/rule-rename-repoints.test.tsx",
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
      "renderer/settings/sections/sound-plot-card.test.tsx",
      "renderer/settings/sections/spl-history-rerun-rows.test.tsx",
      "renderer/settings/sections/spl-lane-planned.test.tsx",
      "renderer/settings/sections/spl-metric-toggle.test.tsx",
      "renderer/settings/sections/spl-series-live.test.tsx",
      "renderer/settings/sections/stageplots-backgrounds-card.test.tsx",
      "renderer/settings/sections/stageplots-edit.test.tsx",
      "renderer/settings/sections/stageplots-publish-card.test.tsx",
      "renderer/settings/sections/update-lock-affordance.test.tsx",
      "renderer/settings/sections/update-lock-read.test.tsx",
      "renderer/settings/sections/video-relay-ffmpeg.test.tsx",
      "renderer/settings/sections/video-relay-ports.test.tsx",
      "renderer/settings/sections/view-detail-columns.test.tsx",
      "renderer/settings/sections/view-detail-writes.test.tsx",
      "renderer/settings/sections/whats-new.test.tsx",
      "scripts/docs-screenshots/docs-screenshots.test.ts",
      "scripts/verified-tree.test.ts",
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
      const found = files.filter(({ file, text }) => text.includes(base.word) && base.byHandIn(file, text)).map((f) => f.file);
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
