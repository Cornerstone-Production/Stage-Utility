// exit-bound.ts — how long this server takes to leave, and how long anything
// waiting for it to leave waits before it ends it. Its own module, with no
// imports, so shutdown.ts, update/relaunch.ts and the update strategies can all
// read it: shutdown.ts imports relaunch.ts, so neither can import the other's.

/**
 * The longest the way out (shutdown.ts) takes, from its start to the exit.
 * shutdown.test.ts holds the steps' bounds inside it.
 */
export const EXIT_BOUND_MS = 15_500;

/**
 * How long anything that waits for this server to exit (the relaunch kick on
 * launchd, a Homebrew update's bootout, scripts/stage-upgrade's, and the four
 * update scripts, which the updater hands it as STAGE_UPDATE_EXIT_WAIT_SEC) waits
 * before it ends the process: the way out, plus exitForRestart's longest delay
 * (1.2 s) before it, with room for a loaded machine. A process still there
 * after this is past every bound its way out has. relaunch.test.ts holds it
 * above that sum.
 */
export const EXIT_WAIT_SEC = 22;

/**
 * How long a Windows update script waits, after the old server has gone, for a
 * new one to answer before it starts the scheduled task itself: the task's own
 * restart interval (1 minute, install.ps1) plus a slow start. Starting the task
 * only after this means it never starts a second instance beside one the task
 * already started.
 */
export const COMEBACK_WAIT_SEC = 75;

/**
 * How long after an update's build succeeded the server that is to be replaced may
 * still be here before the restart is taken not to have happened. The scripts pause
 * 2 s, wait up to 10 s for an answer and EXIT_WAIT_SEC for the exit, then force it:
 * 34 s. A Homebrew update can take longest: EXIT_WAIT_SEC for its bootout, the 60 s
 * `brew services` gives a stop, and a way out: about 98 s, plus brew's own start.
 */
export const RESTART_BOUND_MS = 3 * 60 * 1000;
