import { DropdownMenu } from "radix-ui";
import { useMemo } from "react";
import type { AssetSession } from "../store/asset-session";
import { roundAt, versionNames } from "../store/compare";
import { useSelect } from "../store/observable";
import { IconButton, Tip, useQuietFocusReturn } from "./controls";
import { Icon } from "./Icon";

const NO_VERSIONS: readonly string[] = [];

/** The key that shows or hides the changes while comparing. */
export const CHANGES_KEY = "M";

/** The versions to compare with, the one compared first when the core no longer holds it, and their names. */
function useVersionChoices(session: AssetSession) {
  const earlier = useSelect(session.state, (state) => state.summary.earlierVersions ?? NO_VERSIONS);
  const shown = useSelect(session.state, (state) => state.version);
  const compare = useSelect(session.state, (state) => state.compare);
  const review = useSelect(session.state, (state) => state.review);
  const exportedAt = useSelect(session.state, (state) => state.summary.exportedAt);
  const options = useMemo(
    () => (compare && !earlier.includes(compare.version) ? [compare.version, ...earlier] : earlier),
    [compare, earlier],
  );
  const names = useMemo(
    () => versionNames(shown === null ? options : [shown, ...options], exportedAt, review),
    [options, shown, exportedAt, review],
  );
  return { compare, options, names, review };
}

function VersionItems({ session }: { session: AssetSession }) {
  const { compare, options, names, review } = useVersionChoices(session);
  return (
    <DropdownMenu.RadioGroup value={compare?.version ?? ""} onValueChange={(version) => session.chooseCompare(version)}>
      {options.map((version) => {
        const round = roundAt(version, review);
        return (
          <DropdownMenu.RadioItem key={version} className="menu-item" value={version}>
            <span className="mi-check">
              <DropdownMenu.ItemIndicator>
                <Icon name="check" />
              </DropdownMenu.ItemIndicator>
            </span>
            <span className="mi-label">Exported {names.get(version)}</span>
            <span className="mi-len">{round === null ? "" : `Round ${round}`}</span>
          </DropdownMenu.RadioItem>
        );
      })}
    </DropdownMenu.RadioGroup>
  );
}

/** The versions this run of Arcue still holds, to show one beside the version on screen; absent when there is none. */
export function CompareMenu({ session }: { session: AssetSession }) {
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const { compare, options } = useVersionChoices(session);
  const quietReturn = useQuietFocusReturn();
  if (options.length === 0) return null;
  return (
    <DropdownMenu.Root modal={false}>
      <Tip label="Compare versions" side="bottom">
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className={compare === null ? "ibtn" : "ibtn is-on"}
            aria-label="Compare versions"
            disabled={!ready}
            onFocus={quietReturn.onFocus}
          >
            <Icon name="history" />
          </button>
        </DropdownMenu.Trigger>
      </Tip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu"
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          onCloseAutoFocus={quietReturn.onCloseAutoFocus}
        >
          <DropdownMenu.Label className="menu-label">Compare with</DropdownMenu.Label>
          <VersionItems session={session} />
          {compare ? (
            <>
              <DropdownMenu.Separator className="menu-sep" />
              <DropdownMenu.CheckboxItem
                className="menu-item"
                checked={compare.heatmap}
                onCheckedChange={(checked) => session.setHeatmap(checked === true)}
              >
                <span className="mi-check">
                  <DropdownMenu.ItemIndicator>
                    <Icon name="check" />
                  </DropdownMenu.ItemIndicator>
                </span>
                <span className="mi-label">Show changes</span>
                <span className="mi-len">{CHANGES_KEY}</span>
              </DropdownMenu.CheckboxItem>
              <DropdownMenu.Item className="menu-item" onSelect={() => session.chooseCompare(null)}>
                <span className="mi-check" />
                <span className="mi-label">Stop comparing</span>
              </DropdownMenu.Item>
            </>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * The bar over the 3D view while two versions are compared: the earlier version, which opens the versions to compare
 * with, the changes toggle and a cross that stops comparing.
 */
export function CompareBar({ session }: { session: AssetSession }) {
  const { compare, names } = useVersionChoices(session);
  const quietReturn = useQuietFocusReturn();
  if (!compare) return null;
  const name = names.get(compare.version);
  return (
    <div className="offer cmp-bar" role="toolbar" aria-label="Comparison">
      <Icon name="history" className="cmp-bar-icon" />
      <span className="offer-text cmp-bar-label">Compared with</span>
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="cmp-version"
            aria-label={`Compared with ${name}`}
            onFocus={quietReturn.onFocus}
          >
            <span>{name}</span>
            <Icon name="chevronDown" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="menu"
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

/**
 * Names the version a pane shows while two versions are compared: "Before" and its export time in the earlier pane,
 * "After" and its export time in the other.
 */
export function CompareCaption({ session, earlier }: { session: AssetSession; earlier: boolean }) {
  const compare = useSelect(session.state, (state) => state.compare);
  const shown = useSelect(session.state, (state) => state.version);
  const review = useSelect(session.state, (state) => state.review);
  const exportedAt = useSelect(session.state, (state) => state.summary.exportedAt);
  const version = earlier ? (compare?.version ?? null) : shown;
  const names = useMemo(
    () => (compare && shown ? versionNames([shown, compare.version], exportedAt, review) : null),
    [compare, shown, exportedAt, review],
  );
  if (!compare || version === null) return null;
  return (
    <div className="cmp-caption">
      <span className="cmp-name">
        <strong>{earlier ? "Before" : "After"}</strong>
        <span>{names?.get(version)}</span>
      </span>
    </div>
  );
}
