import type { ViewLayout } from "@arcue/protocol";
import type { ViewSide } from "@arcue/viewport";
import { sideAxes } from "@arcue/viewport";
import { DropdownMenu } from "radix-ui";
import type { KeyboardEvent, MouseEvent, RefObject } from "react";
import { memo, useMemo, useRef, useState } from "react";
import { altShortcut, ctrlShortcut } from "../format";
import { SIDE_KEYS, UNREAL_FREE_KEY, UNREAL_SIDE_KEYS } from "../shortcuts";
import type { AssetSession } from "../store/asset-session";
import { useSelect } from "../store/observable";
import { Tip } from "./controls";
import { Icon } from "./Icon";

const SIZE = 84;
const REACH = 30;
/** Axes this close to the view direction, in screen length from 0 to 1, are hidden, as in Unity. */
const HIDDEN_BELOW = 0.3;
const FREE = "free";

const SIDE_NAMES: Record<ViewSide, string> = {
  front: "Front",
  back: "Back",
  right: "Right",
  left: "Left",
  top: "Top",
  bottom: "Bottom",
};

const SIDES: readonly ViewSide[] = ["front", "back", "right", "left", "top", "bottom"];

/** The positive axes, which carry their letter and a line from the center. */
const AXIS_LETTERS: Partial<Record<ViewSide, string>> = { right: "X", top: "Y", front: "Z" };

const PANE_PLACES: Readonly<Record<ViewLayout, readonly string[]>> = {
  single: [],
  columns: ["left", "right"],
  rows: ["top", "bottom"],
  quad: ["top left", "top right", "bottom left", "bottom right"],
};

/** Blender's numpad key and Unreal's Alt key for a side. */
export function sideShortcuts(side: ViewSide): string[] {
  const keys: string[] = [];
  for (const [key, [first, second]] of Object.entries(SIDE_KEYS)) {
    if (side === first) keys.push(key);
    if (side === second) keys.push(ctrlShortcut(key));
  }
  for (const [key, [first, second]] of Object.entries(UNREAL_SIDE_KEYS)) {
    if (side === first) keys.push(altShortcut(key));
    if (side === second) keys.push(altShortcut(key, { shift: true }));
  }
  return keys;
}

/**
 * The axis gizmo in a pane's corner, as in Unity: an axis looks from its side, the center and the name below it switch
 * orthographic, Shift and the center go back to the free view, and the context menu lists every view. Each acts on its
 * pane. In a split view the focused pane's name stands out.
 */
export function ViewGizmo({ session, pane, layout }: { session: AssetSession; pane: number; layout: ViewLayout }) {
  const split = layout !== "single";
  const panePlace = PANE_PLACES[layout][pane];
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const view = useSelect(session.camera, (camera) => camera.views[pane] ?? null);
  const side = useSelect(session.camera, () => session.viewSide(pane));
  const orthographic = useSelect(session.camera, () => session.orthographic(pane));
  const focused = useSelect(session.camera, () => session.viewport?.getLayout().focused === pane);
  const [menuOpen, setMenuOpen] = useState(false);
  const centerRef = useRef<HTMLButtonElement>(null);
  const focusBack = useRef(false);
  const shortcuts = useMemo(
    () => Object.fromEntries(SIDES.map((option) => [option, sideShortcuts(option)])) as Record<ViewSide, string[]>,
    [],
  );
  const camera = view ?? session.viewport?.getLayout().cameras[pane] ?? null;
  if (!ready || !camera) return null;

  const axes = new Map(sideAxes(camera).map((axis) => [axis.side, axis]));
  const openMenu = (event: MouseEvent | KeyboardEvent, fromKeyboard: boolean) => {
    if (menuOpen || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    focusBack.current = fromKeyboard;
    session.focusPane(pane);
    setMenuOpen(true);
  };
  const name = side ? SIDE_NAMES[side] : orthographic ? "Orthographic" : "Perspective";

  return (
    <fieldset
      className="gizmo"
      aria-label={panePlace ? `View orientation, ${panePlace}` : "View orientation"}
      onContextMenu={(event) => openMenu(event, false)}
      onKeyDown={(event) => {
        if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) openMenu(event, true);
      }}
    >
      <div className="gizmo-axes">
        <svg className="gizmo-lines" viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
          {SIDES.filter((option) => AXIS_LETTERS[option]).map((option) => {
            const axis = axes.get(option);
            const length = axis ? Math.hypot(axis.x, axis.y) : 0;
            if (!axis || length < HIDDEN_BELOW) return null;
            const [x, y] = place(axis.x, axis.y);
            return <line key={option} x1={SIZE / 2} y1={SIZE / 2} x2={x} y2={y} opacity={fade(length)} />;
          })}
        </svg>
        <Tip label={orthographic ? "Perspective" : "Orthographic"} shortcut="5" side="left">
          <button
            ref={centerRef}
            type="button"
            className="gizmo-center"
            aria-label="Orthographic"
            aria-pressed={orthographic}
            onClick={(event) => {
              session.focusPane(pane);
              if (event.shiftKey) session.viewFree();
              else session.toggleOrthographic();
            }}
          />
        </Tip>
        {SIDES.map((option) => {
          const axis = axes.get(option);
          const length = axis ? Math.hypot(axis.x, axis.y) : 0;
          const [x, y] = axis ? place(axis.x, axis.y) : [SIZE / 2, SIZE / 2];
          return (
            <GizmoAxis
              key={option}
              side={option}
              x={round(x, 10)}
              y={round(y, 10)}
              layer={10 + Math.round((axis?.depth ?? 0) * 4)}
              opacity={round(fade(length), 100)}
              hidden={length < HIDDEN_BELOW}
              shortcuts={shortcuts[option]}
              session={session}
              pane={pane}
              center={centerRef}
            />
          );
        })}
      </div>
      <button
        type="button"
        className={split && focused ? "gizmo-name is-focused" : "gizmo-name"}
        tabIndex={-1}
        aria-hidden="true"
        onClick={() => {
          session.focusPane(pane);
          session.toggleOrthographic();
        }}
      >
        {name}
      </button>
      <GizmoMenu
        session={session}
        pane={pane}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        side={side}
        orthographic={orthographic}
        shortcuts={shortcuts}
        focusBack={focusBack}
        center={centerRef}
      />
    </fieldset>
  );
}

/**
 * An axis end. Pressing it from the keyboard moves the focus to the center, since the axis hides once the view looks
 * along it.
 */
const GizmoAxis = memo(function GizmoAxis({
  side,
  x,
  y,
  layer,
  opacity,
  hidden,
  shortcuts,
  session,
  pane,
  center,
}: {
  side: ViewSide;
  x: number;
  y: number;
  layer: number;
  opacity: number;
  hidden: boolean;
  shortcuts: readonly string[];
  session: AssetSession;
  pane: number;
  center: RefObject<HTMLButtonElement | null>;
}) {
  const letter = AXIS_LETTERS[side];
  return (
    <Tip label={SIDE_NAMES[side]} shortcut={shortcuts} side="left">
      <button
        type="button"
        className={letter ? "gizmo-axis is-positive" : "gizmo-axis"}
        style={{ left: x, top: y, opacity, zIndex: layer, visibility: hidden ? "hidden" : undefined }}
        aria-label={SIDE_NAMES[side]}
        onClick={(event) => {
          session.focusPane(pane);
          session.viewFrom(side);
          if (event.detail === 0) center.current?.focus();
        }}
      >
        {letter ? <span aria-hidden="true">{letter}</span> : null}
      </button>
    </Tip>
  );
});

/** The gizmo's context menu, for its pane, which returns the focus to the center when the keyboard opened it. */
const GizmoMenu = memo(function GizmoMenu({
  session,
  pane,
  open,
  onOpenChange,
  side,
  orthographic,
  shortcuts,
  focusBack,
  center,
}: {
  session: AssetSession;
  pane: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: ViewSide | null;
  orthographic: boolean;
  shortcuts: Readonly<Record<ViewSide, readonly string[]>>;
  focusBack: RefObject<boolean>;
  center: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <DropdownMenu.Trigger asChild>
        <span className="gizmo-anchor" aria-hidden="true" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu"
          side="bottom"
          align="end"
          sideOffset={4}
          collisionPadding={8}
          aria-label="View"
          aria-labelledby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (focusBack.current) center.current?.focus();
            focusBack.current = false;
          }}
        >
          <DropdownMenu.RadioGroup
            value={side ?? FREE}
            onValueChange={(value) => {
              session.focusPane(pane);
              const picked = SIDES.find((option) => option === value);
              if (picked) session.viewFrom(picked);
              else session.viewFree();
            }}
          >
            <MenuRadio value={FREE} label="Free" shortcuts={[altShortcut(UNREAL_FREE_KEY)]} />
            {SIDES.map((option) => (
              <MenuRadio key={option} value={option} label={SIDE_NAMES[option]} shortcuts={shortcuts[option]} />
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="menu-sep" />
          <DropdownMenu.CheckboxItem
            className="menu-item"
            checked={orthographic}
            onCheckedChange={() => {
              session.focusPane(pane);
              session.toggleOrthographic();
            }}
          >
            <span className="mi-check">
              <DropdownMenu.ItemIndicator>
                <Icon name="check" />
              </DropdownMenu.ItemIndicator>
            </span>
            <span className="mi-label">Orthographic</span>
            <span className="mi-len">5</span>
          </DropdownMenu.CheckboxItem>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
});

function MenuRadio({ value, label, shortcuts }: { value: string; label: string; shortcuts: readonly string[] }) {
  return (
    <DropdownMenu.RadioItem className="menu-item" value={value}>
      <span className="mi-check">
        <DropdownMenu.ItemIndicator>
          <Icon name="check" />
        </DropdownMenu.ItemIndicator>
      </span>
      <span className="mi-label">{label}</span>
      <span className="mi-len">
        {shortcuts.map((key) => (
          <span key={key} className="mi-key">
            {key}
          </span>
        ))}
      </span>
    </DropdownMenu.RadioItem>
  );
}

function place(x: number, y: number): [number, number] {
  return [SIZE / 2 + x * REACH, SIZE / 2 + y * REACH];
}

/** Fades an axis in as it turns away from the view direction. */
function fade(length: number): number {
  return Math.min(1, Math.max(0, (length - 0.2) / 0.3));
}

function round(value: number, steps: number): number {
  return Math.round(value * steps) / steps;
}
