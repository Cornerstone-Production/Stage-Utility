// The layout editor on a saved view: the view detail panel's and a console's.
// Every save carries the revision this editor opened, so a save built on a layout
// someone else has since replaced gets handleSetViewLayout's conflict dialog.

import { useRef, useState } from "react";
import { LayoutEditor } from "./layout-editor";
import type { ListRead } from "../components/integration-row-list";
import type { SectionHandlers } from "../settings/types";

export function ViewLayoutEditor({
  view,
  templates,
  templatesRead,
  handlers,
  startEditing,
  onExit,
}: {
  view: View;
  templates: LayoutTemplate[];
  templatesRead?: ListRead;
  handlers: Pick<
    SectionHandlers,
    "handleSetViewLayout" | "handleSaveLayoutTemplate" | "handleUpdateLayoutTemplate" | "handleDeleteLayoutTemplate"
  >;
  startEditing?: boolean;
  onExit?: () => void;
}) {
  // The revision THIS editing session started from. Not read off the live `view`
  // at save time: that moves the moment anyone else saves, so every save would
  // look up to date. Advanced by this editor's own saves, and past the server's bind
  // of a Button this editor picked for, when that bind is the only change since: a
  // ref, because Save reads it straight after waiting for that pick. A view never saved
  // has no `layoutRev`: that is revision 0, and sent as nothing the server would
  // write over anything. Callers key this component by view, so it never carries
  // one view's revision to another.
  const sessionRev = useRef(view.layoutRev ?? 0);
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
      templatesRead={templatesRead}
      onSave={async (layout) => {
        const r = await handlers.handleSetViewLayout(view.id, layout, sessionRev.current);
        sessionRev.current = r.rev;
        if (r.discarded) setEditorEpoch((e) => e + 1);
      }}
      onServerBound={(rev) => {
        if (rev === sessionRev.current + 1) sessionRev.current = rev;
      }}
      onSaveTemplate={handlers.handleSaveLayoutTemplate}
      onUpdateTemplate={handlers.handleUpdateLayoutTemplate}
      onDeleteTemplate={handlers.handleDeleteLayoutTemplate}
    />
  );
}
