import type { FrameRange, GhostView } from "@arcue/protocol";
import { MAX_GHOST_POSES, MAX_GHOST_STEP, MAX_GHOSTS } from "@arcue/protocol";
import type { Clip } from "@arcue/scene";
import { lastFrame } from "@arcue/scene";
import type { GhostFrame } from "@arcue/viewport";
import { ghostFrames, ghostStep } from "@arcue/viewport";
import { DropdownMenu, Popover } from "radix-ui";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatSeconds, rangeLabel } from "../format";
import type { AssetSession } from "../store/asset-session";
import { useSelect } from "../store/observable";
import type { MarkerBar, TimelineMarker } from "../store/timeline";
import {
  draftCountsByClip,
  frameAt,
  keyFrames,
  percentOf,
  rulerTicks,
  SPEEDS,
  timelineMarkers,
} from "../store/timeline";
import { clipGroups } from "../store/view-files";
import type { WorkspaceStore } from "../store/workspace-store";
import { IconButton, Tip, useQuietFocusReturn } from "./controls";
import { Icon } from "./Icon";

const REST_VALUE = "";

export function Timeline({ store, session }: { store: WorkspaceStore; session: AssetSession }) {
  const scene = useSelect(session.state, (state) => state.scene);
  const clipName = useSelect(session.state, (state) => state.clip);
  const loop = useSelect(session.state, (state) => state.loop);
  const range = useSelect(session.state, (state) => state.range);
  const playing = useSelect(session.time, (state) => state.playing);
  const playable = useSelect(session.state, () => session.canPlay());
  const clip = useMemo(() => scene?.clips.find((candidate) => candidate.name === clipName) ?? null, [scene, clipName]);
  if (scene && scene.clips.length === 0) return null;
  const steppable = clip !== null && lastFrame(clip) > 0;
  return (
    <section className="timeline" aria-label="Timeline">
      <div className="tl-bar">
        <ClipPicker store={store} session={session} clip={clip} />
        <span className="tb-sep" />
        <IconButton
          icon="stepBack"
          label="Previous frame"
          shortcut="←"
          className="tl-step"
          disabled={!steppable}
          onClick={() => session.step(-1)}
        />
        <IconButton
          icon={playing ? "pause" : "play"}
          label={playing ? "Pause" : "Play"}
          shortcut="Space"
          disabled={!playable}
          onClick={() => session.togglePlaying()}
        />
        <IconButton
          icon="stepForward"
          label="Next frame"
          shortcut="→"
          className="tl-step"
          disabled={!steppable}
          onClick={() => session.step(1)}
        />
        <IconButton
          icon="loop"
          label="Loop"
          pressed={loop}
          disabled={!playable}
          onClick={() => session.setLoop(!loop)}
        />
        <GhostsControl session={session} clip={clip} />
        <SpeedMenu session={session} disabled={!playable} />
        {range ? (
          <span className="chip range-chip">
            <Icon name="range" />
            <span>{rangeLabel(range)}</span>
            <Tip label="Clear range" shortcut="Esc">
              <button type="button" className="chip-x" aria-label="Clear range" onClick={() => session.setRange(null)}>
                <Icon name="trash" />
              </button>
            </Tip>
          </span>
        ) : null}
        <span className="grow" />
        <FrameCounter session={session} clip={clip} />
      </div>
      <Track session={session} clip={clip} />
    </section>
  );
}

function ClipPicker({ store, session, clip }: { store: WorkspaceStore; session: AssetSession; clip: Clip | null }) {
  const scene = useSelect(session.state, (state) => state.scene);
  const review = useSelect(session.state, (state) => state.review);
  const modelName = useSelect(session.state, (state) => state.summary.name);
  const counts = useMemo(() => draftCountsByClip(review), [review]);
  const groups = useMemo(() => clipGroups(scene?.clips ?? [], modelName), [scene, modelName]);
  const item = (candidate: Clip) => (
    <MenuItem
      key={candidate.name}
      value={candidate.name}
      label={candidate.displayName}
      count={counts.get(candidate.name) ?? 0}
      detail={`${lastFrame(candidate)} f`}
    />
  );
  const restCount = counts.get(null) ?? 0;
  const name = clip?.displayName ?? "Rest pose";
  const grouped = groups.length > 1 || groups.some((group) => group.removable);
  const quietReturn = useQuietFocusReturn();
  return (
    <DropdownMenu.Root modal={false}>
      <Tip label="Clip">
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="clip-btn"
            aria-label={`Clip: ${name}`}
            disabled={!scene}
            onFocus={quietReturn.onFocus}
          >
            <Icon name="film" />
            <span className="clip-name">{name}</span>
            {clip ? <span className="clip-len">{lastFrame(clip)} f</span> : null}
            <Icon name="chevronDown" />
          </button>
        </DropdownMenu.Trigger>
      </Tip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu"
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          onCloseAutoFocus={quietReturn.onCloseAutoFocus}
        >
          <DropdownMenu.RadioGroup
            value={clip?.name ?? REST_VALUE}
            onValueChange={(value) => session.setClip(value === REST_VALUE ? null : value)}
          >
            <MenuItem value={REST_VALUE} label="Rest pose" count={restCount} />
            <DropdownMenu.Separator className="menu-sep" />
            {grouped
              ? groups.map((group, index) => (
                  <DropdownMenu.Group key={group.file ?? ""} aria-label={group.file ?? modelName}>
                    {index > 0 ? <DropdownMenu.Separator className="menu-sep" /> : null}
                    {group.file !== null ? (
                      <ClipGroupLabel
                        file={group.file}
                        onRemove={
                          group.removable
                            ? () => void store.removeFileFromView(session.assetId, group.file ?? "")
                            : undefined
                        }
                      />
                    ) : null}
                    {group.clips.map(item)}
                  </DropdownMenu.Group>
                ))
              : scene?.clips.map(item)}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * An added file's name over its clips. When the file can leave the view, hovering the name shows a trash button, which
 * is also a menu item, so the arrow keys reach it.
 */
function ClipGroupLabel({ file, onRemove }: { file: string; onRemove: (() => void) | undefined }) {
  return (
    <DropdownMenu.Label className="menu-label clip-group">
      <span className="mi-label" title={file}>
        {file}
      </span>
      {onRemove ? (
        <Tip label="Remove from view">
          <DropdownMenu.Item asChild textValue={file} onSelect={onRemove}>
            <button type="button" className="ibtn ibtn-sm clip-remove" aria-label={`Remove ${file} from the view`}>
              <Icon name="trash" />
            </button>
          </DropdownMenu.Item>
        </Tip>
      ) : null}
    </DropdownMenu.Label>
  );
}

function MenuItem({ value, label, count, detail }: { value: string; label: string; count?: number; detail?: string }) {
  return (
    <DropdownMenu.RadioItem className="menu-item" value={value}>
      <span className="mi-check">
        <DropdownMenu.ItemIndicator>
          <Icon name="check" />
        </DropdownMenu.ItemIndicator>
      </span>
      <span className="mi-label">{label}</span>
      {count ? (
        <span className="mi-count" role="img" aria-label={`${count} draft${count === 1 ? "" : "s"}`}>
          {count}
        </span>
      ) : null}
      {detail ? <span className="mi-len">{detail}</span> : null}
    </DropdownMenu.RadioItem>
  );
}

function SpeedMenu({ session, disabled }: { session: AssetSession; disabled: boolean }) {
  const speed = useSelect(session.state, (state) => state.speed);
  const quietReturn = useQuietFocusReturn();
  return (
    <DropdownMenu.Root modal={false}>
      <Tip label="Playback speed">
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="speed"
            aria-label={`Playback speed: ${speed}×`}
            disabled={disabled}
            onFocus={quietReturn.onFocus}
          >
            {speed}×
          </button>
        </DropdownMenu.Trigger>
      </Tip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu menu-narrow"
          side="top"
          align="start"
          sideOffset={6}
          onCloseAutoFocus={quietReturn.onCloseAutoFocus}
        >
          <DropdownMenu.RadioGroup value={String(speed)} onValueChange={(value) => session.setSpeed(Number(value))}>
            {SPEEDS.map((option) => (
              <MenuItem key={option} value={String(option)} label={`${option}×`} />
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** The ghosts' toggle and, beside it, their settings, which are there also while the ghosts are off. */
function GhostsControl({ session, clip }: { session: AssetSession; clip: Clip | null }) {
  const ghosts = useSelect(session.state, (state) => state.ghosts);
  const available = clip !== null && lastFrame(clip) > 0;
  const unavailable = available ? undefined : clip ? "The clip has one frame" : "Pick a clip to see ghosts";
  const quietReturn = useQuietFocusReturn();
  return (
    <span className="tl-ghosts">
      <IconButton
        icon="ghosts"
        label="Ghosts"
        shortcut="G"
        pressed={available && ghosts.shown}
        unavailable={unavailable}
        onClick={() => session.setGhosts({ shown: !ghosts.shown })}
      />
      <Popover.Root>
        <Tip label="Ghost settings">
          <Popover.Trigger asChild>
            <button
              type="button"
              className="ibtn tl-ghosts-more"
              aria-label="Ghost settings"
              disabled={!available}
              onFocus={quietReturn.onFocus}
            >
              <Icon name="chevronUp" />
            </button>
          </Popover.Trigger>
        </Tip>
        <Popover.Portal>
          <Popover.Content
            className="popover ghost-pop"
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={8}
            onCloseAutoFocus={quietReturn.onCloseAutoFocus}
          >
            {clip ? <GhostSettings session={session} clip={clip} ghosts={ghosts} /> : null}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </span>
  );
}

function GhostSettings({ session, clip, ghosts }: { session: AssetSession; clip: Clip; ghosts: GhostView }) {
  const range = usePlaybackRange(session);
  const change = (patch: Partial<GhostView>) => session.setGhosts({ ...patch, shown: true });
  const across = ghosts.mode === "across";
  const span = range ? "range" : "clip";
  return (
    <div className="gp">
      <div className="gp-head">
        <strong>Ghosts</strong>
        <kbd>G</kbd>
      </div>
      <fieldset className="gp-mode" aria-label="Ghosts show">
        <button type="button" aria-pressed={!across} onClick={() => change({ mode: "around" })}>
          Around frame
        </button>
        <button type="button" aria-pressed={across} onClick={() => change({ mode: "across" })}>
          Across {span}
        </button>
      </fieldset>
      {across ? (
        <Stepper
          label="Poses"
          less="Fewer poses"
          more="More poses"
          value={ghosts.poses}
          min={2}
          max={MAX_GHOST_POSES}
          onChange={(poses) => change({ poses })}
        />
      ) : (
        <>
          <Stepper
            label="Before"
            less="Fewer ghosts before"
            more="More ghosts before"
            side="before"
            value={ghosts.before}
            min={0}
            max={MAX_GHOSTS}
            onChange={(before) => change({ before })}
          />
          <Stepper
            label="After"
            less="Fewer ghosts after"
            more="More ghosts after"
            side="after"
            value={ghosts.after}
            min={0}
            max={MAX_GHOSTS}
            onChange={(after) => change({ after })}
          />
          <Stepper
            label="Every"
            less="Fewer frames apart"
            more="More frames apart"
            unit="frames"
            value={ghostStep(ghosts, clip.fps)}
            min={1}
            max={MAX_GHOST_STEP}
            onChange={(step) => change({ step })}
          />
        </>
      )}
      {across ? (
        <p className="gp-legend">
          <span className="gp-dot is-before" />
          Before
          <span className="gp-dot is-after" />
          After
        </p>
      ) : null}
      <p className="gp-hint">
        {across
          ? `Poses spread over the ${span}. They stay while it plays.`
          : "Poses before and after the frame. They hide while the clip plays."}
      </p>
    </div>
  );
}

function Stepper({
  label,
  less,
  more,
  side,
  unit,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  less: string;
  more: string;
  side?: GhostFrame["side"];
  unit?: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't lay out its legend in a row.
    <div className="gp-row" role="group" aria-label={label}>
      <span className="gp-label">
        {side ? <span className={`gp-dot is-${side}`} /> : null}
        {label}
      </span>
      <span className="gp-stepper">
        <IconButton
          icon="minus"
          label={less}
          small
          disabled={value <= min}
          onClick={() => onChange(Math.max(min, value - 1))}
        />
        <output className="gp-value" aria-label={label}>
          {value}
        </output>
        <IconButton
          icon="plus"
          label={more}
          small
          disabled={value >= max}
          onClick={() => onChange(Math.min(max, value + 1))}
        />
      </span>
      <span className="gp-unit">{unit}</span>
    </div>
  );
}

function FrameCounter({ session, clip }: { session: AssetSession; clip: Clip | null }) {
  const frame = useSelect(session.time, () => session.currentFrame());
  if (!clip) {
    return (
      <Tip label="Rest pose">
        <span className="counter" role="img" aria-label="Rest pose">
          <b>–</b>
          <span>/</span>
          <span>–</span>
        </span>
      </Tip>
    );
  }
  const last = lastFrame(clip);
  const tip = `${formatSeconds(frame / clip.fps)} of ${formatSeconds(last / clip.fps, 2)}`;
  return (
    <Tip label={tip}>
      <span className="counter" role="img" aria-label={`Frame ${frame} of ${last}`}>
        <b>{frame}</b>
        <span>/</span>
        <span>{last}</span>
      </span>
    </Tip>
  );
}

function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function Track({ session, clip }: { session: AssetSession; clip: Clip | null }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const width = useWidth(trackRef);
  const range = useSelect(session.state, (state) => state.range);
  const last = clip ? lastFrame(clip) : 0;
  return (
    <div className={`tl-track${clip ? "" : " is-rest"}`} ref={trackRef}>
      {clip ? (
        <>
          <Ruler session={session} clip={clip} width={width} />
          <Lane session={session} clip={clip} />
          {range ? (
            <div
              className="tl-range"
              style={{ left: percentOf(range.start, last), width: percentOf(range.end - range.start, last) }}
            />
          ) : null}
          <Playhead session={session} clip={clip} />
        </>
      ) : (
        <div className="tl-rest" />
      )}
    </div>
  );
}

/** A press on a timeline strip, which ends when the pointer is released, the strip loses it, or the strip unmounts. */
function useStripHandler(
  clip: Clip,
  onStart: (frame: number) => (frame: number, moved: boolean) => void,
  onEnd: (start: number, moved: boolean) => void,
) {
  const endPress = useRef<(() => void) | null>(null);
  useEffect(() => () => endPress.current?.(), []);
  return (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    event.preventDefault();
    endPress.current?.();
    const element = event.currentTarget;
    element.setPointerCapture?.(event.pointerId);
    const last = lastFrame(clip);
    const frameFor = (clientX: number) => {
      const rect = element.getBoundingClientRect();
      return frameAt((clientX - rect.left) / Math.max(1, rect.width), last);
    };
    const start = frameFor(event.clientX);
    const startX = event.clientX;
    let moved = false;
    const onMove = onStart(start);
    const move = (moveEvent: PointerEvent) => {
      if (!moved && Math.abs(moveEvent.clientX - startX) > 3) moved = true;
      onMove(frameFor(moveEvent.clientX), moved);
    };
    const end = () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", end);
      element.removeEventListener("pointercancel", end);
      element.removeEventListener("lostpointercapture", end);
      endPress.current = null;
      onEnd(start, moved);
    };
    endPress.current = end;
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", end);
    element.addEventListener("pointercancel", end);
    element.addEventListener("lostpointercapture", end);
  };
}

/** The range playback loops in: the one picked on the timeline, else the selected comment's. */
function usePlaybackRange(session: AssetSession): FrameRange | null {
  const start = useSelect(session.state, () => session.playbackRange()?.start ?? null);
  const end = useSelect(session.state, () => session.playbackRange()?.end ?? null);
  return useMemo(() => (start === null || end === null ? null : { start, end }), [start, end]);
}

/** The frames of the ghosts on screen, as the 3D view picks them. */
function useGhostFrames(session: AssetSession, clip: Clip): GhostFrame[] {
  const ghosts = useSelect(session.state, (state) => state.ghosts);
  const range = usePlaybackRange(session);
  const loop = useSelect(session.state, (state) => state.loop);
  const frame = useSelect(session.time, () => session.currentFrame());
  const playing = useSelect(session.time, (state) => state.playing);
  return useMemo(
    () =>
      !ghosts.shown || (playing && ghosts.mode === "around")
        ? []
        : ghostFrames({ settings: ghosts, last: lastFrame(clip), fps: clip.fps, frame, range, loop }),
    [ghosts, clip, frame, range, loop, playing],
  );
}

function Ruler({ session, clip, width }: { session: AssetSession; clip: Clip; width: number }) {
  const last = lastFrame(clip);
  const ruler = useMemo(() => rulerTicks(last, width, keyFrames(clip)), [last, width, clip]);
  const ghosts = useGhostFrames(session, clip);
  const wasPlaying = useRef(false);
  const onPointerDown = useStripHandler(
    clip,
    (start) => {
      wasPlaying.current = session.time.get().playing;
      if (wasPlaying.current) session.setPlaying(false);
      session.setFrame(start);
      return (frame, moved) => {
        if (moved) session.setFrame(frame);
      };
    },
    (_start, moved) => {
      if (wasPlaying.current && !moved) session.setPlaying(true);
    },
  );
  const tickHeight = 7;
  const minorHeight = 3.5;
  const baseline = 24;
  return (
    <div className="tl-ruler" onPointerDown={onPointerDown}>
      <svg className="ruler-svg" width="100%" height={baseline} aria-hidden="true">
        {ruler.ticks.map((tick) => {
          const x = `${((tick.frame / last) * 100).toFixed(3)}%`;
          const height = ruler.mode === "keys" ? 5 : tick.major ? tickHeight : minorHeight;
          const kind = ruler.mode === "keys" ? "tk tk-key" : tick.major ? "tk tk-major" : "tk";
          return <line key={tick.frame} x1={x} x2={x} y1={baseline - height} y2={baseline} className={kind} />;
        })}
        {ruler.labels.map((frame) => (
          <text
            key={frame}
            x={`${((frame / last) * 100).toFixed(3)}%`}
            y={baseline - tickHeight - 3}
            className="tk-label"
            textAnchor={frame === 0 ? "start" : frame === last ? "end" : "middle"}
          >
            {frame}
          </text>
        ))}
        {ghosts.map((ghost) => (
          <circle
            key={ghost.frame}
            cx={`${((ghost.frame / last) * 100).toFixed(3)}%`}
            cy={baseline - 2.5}
            r={2.5}
            className={`tk-ghost is-${ghost.side}`}
          />
        ))}
      </svg>
    </div>
  );
}

function Lane({ session, clip }: { session: AssetSession; clip: Clip }) {
  const review = useSelect(session.state, (state) => state.review);
  const selection = useSelect(session.state, (state) => state.selection);
  const { bars, dots } = useMemo(() => timelineMarkers(review, clip.name, selection), [review, clip.name, selection]);
  const last = lastFrame(clip);
  const onPointerDown = useStripHandler(
    clip,
    (start) => (frame, moved) => {
      if (!moved) return;
      if (session.time.get().playing) session.setPlaying(false);
      session.setRange({ start: Math.min(start, frame), end: Math.max(start, frame) });
      session.setFrame(Math.min(start, frame));
    },
    (start, moved) => {
      if (moved) return;
      session.setRange(null);
      session.setFrame(start);
    },
  );
  return (
    <div className="tl-lane" onPointerDown={onPointerDown}>
      {bars.map((bar) => (
        <MarkerButton
          key={bar.id}
          session={session}
          marker={bar}
          shape="bar"
          style={{ left: percentOf(bar.start, last), width: percentOf(bar.end - bar.start, last) }}
        />
      ))}
      {dots.map(({ frame, markers }) =>
        markers.length === 1 && markers[0] ? (
          <MarkerButton
            key={markers[0].id}
            session={session}
            marker={markers[0]}
            shape="dot"
            style={{ left: percentOf(frame, last) }}
          />
        ) : (
          <span key={`group-${frame}`} className="mk mk-group" style={{ left: percentOf(frame, last) }}>
            {markers.map((marker) => (
              <MarkerButton key={marker.id} session={session} marker={marker} shape="dot" />
            ))}
          </span>
        ),
      )}
    </div>
  );
}

function MarkerButton({
  session,
  marker,
  shape,
  style,
}: {
  session: AssetSession;
  marker: TimelineMarker | MarkerBar;
  shape: "dot" | "bar";
  style?: { left: string; width?: string };
}) {
  const label = marker.status === "draft" ? marker.text : `Round ${marker.round ?? "?"}: ${marker.text}`;
  const classes = ["mk", `mk-${shape}`, `is-${marker.status}`, marker.selected ? "is-selected" : ""]
    .filter(Boolean)
    .join(" ");
  const content =
    marker.status === "draft" ? (
      shape === "bar" ? (
        <span className="mk-n">{marker.number}</span>
      ) : (
        marker.number
      )
    ) : marker.status === "resolved" ? (
      <Icon name="check" />
    ) : null;
  return (
    <Tip label={label}>
      <button
        type="button"
        className={classes}
        style={style}
        aria-label={marker.number ? `Comment ${marker.number}: ${marker.text}` : label}
        onClick={() => session.selectComment(marker.id)}
      >
        {content}
      </button>
    </Tip>
  );
}

function Playhead({ session, clip }: { session: AssetSession; clip: Clip }) {
  const frame = useSelect(session.time, () => session.currentFrame());
  const seconds = useSelect(session.time, (state) => state.seconds);
  const playing = useSelect(session.time, (state) => state.playing);
  const last = lastFrame(clip);
  const position = playing ? Math.min(last, seconds * clip.fps) : frame;
  return <div className="tl-head" style={{ left: percentOf(position, last) }} />;
}
