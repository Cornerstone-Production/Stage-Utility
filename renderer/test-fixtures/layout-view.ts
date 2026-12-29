// layout-view.ts — a custom view as a store or an exported file holds it, with one layout
// object for each config given, in order: `<view id>-0`, `<view id>-1`.

import type { View } from "@main/types/views";

export const layoutView = (id: string, name: string, ...configs: Record<string, unknown>[]): View =>
  ({
    id, name, kind: "custom", createdAt: 0,
    layout: {
      version: 1, canvas: { width: 1920, height: 1080 },
      objects: configs.map((config, i) => ({ id: `${id}-${i}`, x: 0, y: 0, w: 1, h: 1, z: i, style: {}, config })),
    },
  }) as unknown as View;
