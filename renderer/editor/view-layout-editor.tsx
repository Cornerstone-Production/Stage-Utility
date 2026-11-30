// The layout editor on a saved view: the view detail panel's and a console's.
//
// Every save carries the revision this editor opened, the first one included, so
// a save built on a layout someone else has since replaced is refused and the
// operator is asked (handleSetViewLayout's conflict dialog) rather than having
// their work, or the other person's, silently lost. A view never saved has no
// `layoutRev`, which is revision 0: sent as nothing, the server would write the
// save over anything.

import { useState } from "react";
import { LayoutEditor } from "./layout-editor";
import type { SectionHandlers } from "../settings/types";

export function ViewLayoutEditor({
  view,
  templates,
  handlers,
  startEditing,
  onExit,
}: {
  view: View;
  templates: LayoutTemplate[];
  handlers: Pick<
    SectionHandlers,
    "handleSetViewLayout" | "handleSaveLayoutTemplate" | "handleUpdateLayoutTemplate" | "handleDeleteLayoutTemplate"
  >;
  startEditing?: boolean;
  onExit?: () => void;
}) {
  // The revision THIS editing session started from. Not read off the live `view`
  // at save time: that moves the moment anyone else saves, so every save would
  // look up to date. Advanced only by this editor's own saves. The caller keys
  // this component by view, so it never carries one view's revision to another.
  const [sessionRev, setSessionRev] = useState(view.layoutRev ?? 0);
  // Remounting on it restarts the canvas on the layout in state, when a conflict
  // is resolved by keeping the other version.
  const [editorEpoch, setEditorEpoch] = useState(0);
  return (
    <LayoutEditor
      key={`${view.id}:${editorEpoch}`}
      view={view}
      startEditing={startEditing}
      onExit={onExit}
      templates={templates}
      onSave={async (layout) => {
        const r = await handlers.handleSetViewLayout(view.id, layout, sessionRev);
        setSessionRev(r.rev);
        if (r.discarded) setEditorEpoch((e) => e + 1);
      }}
      onSaveTemplate={handlers.handleSaveLayoutTemplate}
      onUpdateTemplate={handlers.handleUpdateLayoutTemplate}
      onDeleteTemplate={handlers.handleDeleteLayoutTemplate}
    />
  );
}
