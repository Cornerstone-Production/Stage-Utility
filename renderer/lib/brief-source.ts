import { PUSH_PROTOCOL_LABEL, type VideoSource } from "@main/types/video";

/** The short line under a feed's name: the address, or the kind and protocol. */
export function briefSource(s: VideoSource): string {
  switch (s.kind) {
    case "pull":
    case "external":
      return s.url;
    case "push":
      return `push · ${PUSH_PROTOCOL_LABEL[s.protocol]}`;
    case "embed":
      return `embed · ${s.player === "resi" ? "Resi" : "YouTube"}`;
    case "resi":
      return `Resi · ${s.device}`;
  }
}
