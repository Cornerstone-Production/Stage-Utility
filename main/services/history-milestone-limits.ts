// history-milestone-limits.ts — the one limit on a milestone the server enforces
// and the Settings form mirrors. A module of its own because the renderer may
// not import the store (it pulls in node:crypto and the filesystem).

/**
 * How long a label may be.
 *
 * It is drawn under a chart axis, where the room between two marks is tens of
 * pixels — `fitLabel` truncates anything longer and the full text lives in the
 * hover and the aria-label. Sixty characters is already far more than fits; past
 * that the entry is a paragraph somebody will only ever read in Settings, and
 * the field is the wrong place for it.
 */
export const MAX_LABEL_LENGTH = 60;
