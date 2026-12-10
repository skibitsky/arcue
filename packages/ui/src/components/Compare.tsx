import { DropdownMenu } from "radix-ui";
import { useMemo } from "react";
import type { AssetSession } from "../store/asset-session";
import { diffSummary, roundAt, versionNames } from "../store/compare";
import { useSelect } from "../store/observable";
import { Tip, useQuietFocusReturn } from "./controls";
import { Icon } from "./Icon";

const NO_VERSIONS: readonly string[] = [];

/** The versions this run of Arcue still holds, to show one beside the version on screen; absent when there is none. */
export function CompareMenu({ session }: { session: AssetSession }) {
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const earlier = useSelect(session.state, (state) => state.summary.earlierVersions ?? NO_VERSIONS);
  const shown = useSelect(session.state, (state) => state.version);
  const compare = useSelect(session.state, (state) => state.compare);
  const review = useSelect(session.state, (state) => state.review);
  const quietReturn = useQuietFocusReturn();
  const options = useMemo(
    () => (compare && !earlier.includes(compare.version) ? [compare.version, ...earlier] : earlier),
    [compare, earlier],
  );
  const names = useMemo(
    () => versionNames(shown === null ? options : [shown, ...options], review),
    [options, shown, review],
  );
  if (options.length === 0) return null;
  return (
    <DropdownMenu.Root modal={false}>
      <Tip label="Compare versions" side="bottom">
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="ibtn"
            aria-label="Compare versions"
            aria-pressed={compare !== null}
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
 * Names the version a pane shows while two versions are compared: "Before" and its export time in the earlier pane,
 * "After" in the other, which also says what moved while the heatmap is on.
 */
export function CompareCaption({ session, earlier }: { session: AssetSession; earlier: boolean }) {
  const compare = useSelect(session.state, (state) => state.compare);
  const shown = useSelect(session.state, (state) => state.version);
  const review = useSelect(session.state, (state) => state.review);
  const diff = useSelect(session.state, (state) => state.diff);
  const version = earlier ? (compare?.version ?? null) : shown;
  const names = useMemo(
    () => (compare && shown ? versionNames([shown, compare.version], review) : null),
    [compare, shown, review],
  );
  if (!compare || version === null) return null;
  const legend =
    !earlier && compare.heatmap && diff?.from === compare.version && diff.to === shown ? diffSummary(diff) : null;
  return (
    <div className="cmp-caption">
      <span className="cmp-name">
        <strong>{earlier ? "Before" : "After"}</strong>
        <span>{names?.get(version)}</span>
      </span>
      {legend === null ? null : (
        <span className="cmp-legend">
          <i className="cmp-swatch" aria-hidden="true" />
          {legend}
        </span>
      )}
    </div>
  );
}
