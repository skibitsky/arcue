import { DropdownMenu } from "radix-ui";
import { useMemo } from "react";
import type { AssetSession } from "../store/asset-session";
import { roundAt, versionNames } from "../store/compare";
import { useSelect } from "../store/observable";
import { IconButton, Tip, useQuietFocusReturn } from "./controls";
import { Icon } from "./Icon";

const NO_VERSIONS: readonly string[] = [];

/** The key that shows or hides what moved while comparing. */
export const HEATMAP_KEY = "M";

/** The versions this run of Arcue still holds, to show one beside the version on screen; absent when there is none. */
export function CompareMenu({ session }: { session: AssetSession }) {
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const earlier = useSelect(session.state, (state) => state.summary.earlierVersions ?? NO_VERSIONS);
  const shown = useSelect(session.state, (state) => state.version);
  const compare = useSelect(session.state, (state) => state.compare);
  const review = useSelect(session.state, (state) => state.review);
  const exportedAt = useSelect(session.state, (state) => state.summary.exportedAt);
  const quietReturn = useQuietFocusReturn();
  const options = useMemo(
    () => (compare && !earlier.includes(compare.version) ? [compare.version, ...earlier] : earlier),
    [compare, earlier],
  );
  const names = useMemo(
    () => versionNames(shown === null ? options : [shown, ...options], exportedAt, review),
    [options, shown, exportedAt, review],
  );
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
          <DropdownMenu.RadioGroup
            value={compare?.version ?? ""}
            onValueChange={(version) => session.chooseCompare(version)}
          >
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
                <span className="mi-label">Show what moved</span>
                <span className="mi-len">{HEATMAP_KEY}</span>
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

/** Shows or hides what moved, while two versions are compared. */
export function HeatmapButton({ session }: { session: AssetSession }) {
  const compare = useSelect(session.state, (state) => state.compare);
  if (!compare) return null;
  return (
    <IconButton
      icon="heatmap"
      label="Show what moved"
      shortcut={HEATMAP_KEY}
      tipSide="bottom"
      pressed={compare.heatmap}
      onClick={() => session.setHeatmap(!compare.heatmap)}
    />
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
