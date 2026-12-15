import { DropdownMenu } from "radix-ui";
import { useMemo } from "react";
import { formatWhen } from "../format";
import type { AssetSession } from "../store/asset-session";
import { previousVersion, versionChoices, versionTitle } from "../store/compare";
import { useSelect } from "../store/observable";
import { useMinute } from "./AgentMenu";
import { IconButton, Tip, useQuietFocusReturn } from "./controls";
import { Icon } from "./Icon";

const NO_VERSIONS: readonly string[] = [];

/** The key that shows or hides the changes while comparing. */
export const CHANGES_KEY = "M";

/** The versions to compare with, newest first, as the changes read so far and the versions Arcue holds name them. */
function useVersionChoices(session: AssetSession) {
  const held = useSelect(session.state, (state) => state.summary.earlierVersions ?? NO_VERSIONS);
  const shown = useSelect(session.state, (state) => state.version);
  const compare = useSelect(session.state, (state) => state.compare);
  const review = useSelect(session.state, (state) => state.review);
  const exportedAt = useSelect(session.state, (state) => state.summary.exportedAt);
  const entries = useSelect(session.changes.state, (state) => state.entries);
  const choices = useMemo(
    () => versionChoices(entries, shown, held, compare?.version ?? null, exportedAt, review),
    [entries, shown, held, compare, exportedAt, review],
  );
  return { compare, choices };
}

function VersionItems({ session }: { session: AssetSession }) {
  const { compare, choices } = useVersionChoices(session);
  const earlier = useSelect(session.changes.state, (state) => state.earlier);
  const loading = useSelect(session.changes.state, (state) => state.loading);
  const failed = useSelect(session.changes.state, (state) => state.failed !== null);
  const now = useMinute();
  return (
    <>
      <DropdownMenu.RadioGroup
        value={compare?.version ?? ""}
        onValueChange={(version) => session.chooseCompare(version)}
      >
        {choices.map((choice) => (
          <DropdownMenu.RadioItem
            key={choice.version}
            className="menu-item"
            value={choice.version}
            disabled={!choice.available}
          >
            <span className="mi-check">
              <DropdownMenu.ItemIndicator>
                <Icon name="check" />
              </DropdownMenu.ItemIndicator>
            </span>
            <span className="mi-label" title={choice.title}>
              {choice.title}
            </span>
            <span className="mi-len">
              {!choice.available ? "Not kept" : choice.at === null ? "" : formatWhen(choice.at, new Date(now))}
            </span>
          </DropdownMenu.RadioItem>
        ))}
      </DropdownMenu.RadioGroup>
      {earlier !== null ? (
        <DropdownMenu.Item
          className="menu-item mi-more"
          disabled={loading}
          onSelect={(event) => {
            event.preventDefault();
            void session.changes.retry();
          }}
        >
          <span className="mi-check" />
          <span className="mi-label">
            {loading ? "Loading…" : failed ? "Couldn’t load older versions. Try again" : "Show older"}
          </span>
        </DropdownMenu.Item>
      ) : null}
    </>
  );
}

/**
 * Compares the version on screen with the one before its latest change, or stops; absent until there is an earlier
 * version to compare with.
 */
export function CompareButton({ session }: { session: AssetSession }) {
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const comparing = useSelect(session.state, (state) => state.compare !== null || state.comparing !== null);
  const busy = useSelect(session.state, (state) => state.comparing !== null);
  const held = useSelect(session.state, (state) => state.summary.earlierVersions ?? NO_VERSIONS);
  const shown = useSelect(session.state, (state) => state.version);
  const entries = useSelect(session.changes.state, (state) => state.entries);
  const previous = useMemo(() => previousVersion(entries, shown, held), [entries, shown, held]);
  if (previous === null && !comparing) return null;
  return (
    <IconButton
      icon="history"
      label="Compare with previous version"
      tipSide="bottom"
      pressed={comparing}
      aria-busy={busy || undefined}
      disabled={!ready}
      onClick={() => session.toggleCompare()}
    />
  );
}

/**
 * The bar over the 3D view while two versions are compared: the earlier version, which opens the versions to compare
 * with, the changes toggle and a cross that stops comparing.
 */
export function CompareBar({ session }: { session: AssetSession }) {
  const compare = useSelect(session.state, (state) => state.compare);
  const title = useVersionTitle(session, compare?.version ?? null);
  const quietReturn = useQuietFocusReturn();
  if (!compare) return null;
  return (
    <div className="offer cmp-bar" role="toolbar" aria-label="Comparison">
      <Icon name="history" className="cmp-bar-icon" />
      <span className="offer-text cmp-bar-label">Compared with</span>
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="cmp-version"
            aria-label={`Compared with ${title}`}
            onFocus={quietReturn.onFocus}
          >
            <span className="cmp-version-name">{title}</span>
            <Icon name="chevronDown" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="menu menu-versions"
            side="top"
            align="center"
            sideOffset={8}
            collisionPadding={8}
            onCloseAutoFocus={quietReturn.onCloseAutoFocus}
          >
            <DropdownMenu.Label className="menu-label">Compare with</DropdownMenu.Label>
            <VersionItems session={session} />
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <span className="cmp-sep" aria-hidden="true" />
      <Tip label="Show changes">
        <button
          type="button"
          className="cmp-toggle"
          aria-label="Show changes"
          aria-pressed={compare.heatmap}
          aria-keyshortcuts={CHANGES_KEY}
          onClick={() => session.setHeatmap(!compare.heatmap)}
        >
          <span className="cmp-dot" aria-hidden="true" />
          <span>Changes</span>
          <kbd>{CHANGES_KEY}</kbd>
        </button>
      </Tip>
      <span className="cmp-sep" aria-hidden="true" />
      <IconButton small icon="x" label="Stop comparing" onClick={() => session.chooseCompare(null)} />
    </div>
  );
}

/** What the change that made a version calls it, or its export time when no change read so far names it. */
function useVersionTitle(session: AssetSession, version: string | null): string {
  const review = useSelect(session.state, (state) => state.review);
  const exportedAt = useSelect(session.state, (state) => state.summary.exportedAt);
  const entries = useSelect(session.changes.state, (state) => state.entries);
  return useMemo(
    () => (version === null ? "" : versionTitle(version, entries, exportedAt, review)),
    [version, entries, exportedAt, review],
  );
}

/**
 * Names the version a pane shows while two versions are compared: "Before" and the change that made it in the earlier
 * pane, "After" and its change in the other.
 */
export function CompareCaption({ session, earlier }: { session: AssetSession; earlier: boolean }) {
  const compare = useSelect(session.state, (state) => state.compare);
  const shown = useSelect(session.state, (state) => state.version);
  const version = earlier ? (compare?.version ?? null) : shown;
  const title = useVersionTitle(session, version);
  if (!compare || version === null) return null;
  return (
    <div className="cmp-caption">
      <span className="cmp-name">
        <strong>{earlier ? "Before" : "After"}</strong>
        <span>{title}</span>
      </span>
    </div>
  );
}
