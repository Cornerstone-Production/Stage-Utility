// throwing-start.ts — loaded before server.ts by bootServer's `preload`: the OSC
// targets cannot be read when the OSC manager starts, as a bug in reading them
// would, with a newline in the message to show the line it is said on cannot
// forge another. The manager's own start runs up to that read.

import { oscStore } from "../osc-store.js";

oscStore.load = async () => {
  throw new Error("boom\n[osc] forged line");
};
