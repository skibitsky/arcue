import { useSelect } from "../store/observable";
import type { OpeningTab } from "../store/opening-tab";
import { LoadingStatus } from "./Stage";
import { panelDomId, tabDomId } from "./TitleBar";

/**
 * The window of a tab whose file the host still downloads or reads, until the asset's tab takes its place. Files
 * dropped on it go to `onDropFiles`, as on the empty state.
 */
export function OpeningView({
  opening,
  onDropFiles,
}: {
  opening: OpeningTab;
  onDropFiles?: ((files: File[]) => void) | undefined;
}) {
  const progress = useSelect(opening.state, (state) => state.progress);
  return (
    <main
      className="ws"
      id={panelDomId(opening.id)}
      role="tabpanel"
      aria-labelledby={tabDomId(opening.id)}
      onDragOver={(event) => {
        if (!onDropFiles || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDrop={(event) => {
        if (!onDropFiles) return;
        event.preventDefault();
        const files = [...event.dataTransfer.files];
        if (files.length > 0) onDropFiles(files);
      }}
    >
      <section className="stage">
        <div className="toolbar" />
        <div className="stage-row">
          <div className="viewport-area">
            <LoadingStatus progress={progress} since={opening.startedAt} />
          </div>
        </div>
      </section>
      <div className="timeline" aria-hidden="true">
        <div className="tl-bar" />
        <div className="tl-track is-rest">
          <div className="tl-rest" />
        </div>
      </div>
      <div className="panel" aria-hidden="true">
        <div className="panel-head">
          <span className="panel-title">Comments</span>
        </div>
      </div>
      <div className="statusbar" />
    </main>
  );
}
