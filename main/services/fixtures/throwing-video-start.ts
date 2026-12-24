// throwing-video-start.ts — loaded before server.ts by bootServer's `preload`:
// the video service's start throws, as a feed it cannot read once did.

import { videoService } from "../video/video-service.js";

videoService.init = async () => {
  throw new Error("video feeds unreadable");
};
