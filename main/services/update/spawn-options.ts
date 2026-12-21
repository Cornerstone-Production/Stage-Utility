// spawn-options.ts — how the server starts its update script.
//
// Detached, so the script leads its own process group and outlives the server it
// restarts; stdio ignored, so nothing ties it to the server's pipes; no console
// window on Windows. updater.ts spawns with these, and so does the survival check's
// stand-in server (scripts/survival/parent.ts), so the check runs whatever the
// updater does rather than a copy of it. No imports: survival.yml runs parent.ts
// with plain Node and no `npm ci`.

export const UPDATE_SCRIPT_SPAWN = { detached: true, stdio: "ignore", windowsHide: true } as const;
