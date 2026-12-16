import type { Comment } from "@arcue/protocol";
import type { SpatialAnchor } from "@arcue/scene";
import type { KeyboardEvent, RefObject } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { clipDisplayName, targetLabel, timeLabel } from "../format";
import { isSubmitKey } from "../shortcuts";
import type { AssetSession, CommentBox as CommentBoxState } from "../store/asset-session";
import { placeBox } from "../store/box-placement";
import { currentMessage } from "../store/history";
import { useSelect } from "../store/observable";
import { viewChip } from "../store/outline";
import { Chip, fitHeight, IconButton, Tip } from "./controls";
import { Icon } from "./Icon";

/** The layer over the 3D view that holds the comment box, or the selected sent comment's text, beside its pin. */
export function CommentBoxLayer({ session }: { session: AssetSession }) {
  const box = useSelect(session.state, (state) => state.box);
  const shown = useSelect(session.state, (state) => {
    if (state.box || state.selection === null) return null;
    const comment = state.review?.comments.find((entry) => entry.id === state.selection);
    return comment && comment.status !== "draft" ? comment : null;
  });
  return (
    <div className="box-layer">
      {box ? (
        <CommentBox key={box.id} session={session} box={box} />
      ) : shown ? (
        <CommentBubble key={shown.id} session={session} comment={shown} />
      ) : null}
    </div>
  );
}

/** Keeps an element beside its pin as the camera and the clip move. */
function usePinPlacement(ref: RefObject<HTMLElement | null>, session: AssetSession, target: SpatialAnchor | null) {
  useLayoutEffect(() => {
    const element = ref.current;
    const layer = element?.parentElement;
    if (!element || !layer) return;
    const place = () => {
      const position = target ? session.screenPosition(target) : null;
      const placement = placeBox(
        position,
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: layer.clientWidth, height: layer.clientHeight },
      );
      element.style.translate = `${Math.round(placement.x)}px ${Math.round(placement.y)}px`;
      element.dataset.side = placement.side;
    };
    place();
    const unsubscribers = [session.camera.subscribe(place), session.time.subscribe(place)];
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(element);
    observer?.observe(layer);
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      observer?.disconnect();
    };
  }, [ref, session, target]);
}

/** What a sent or resolved comment says, read-only, beside its pin. */
function CommentBubble({ session, comment }: { session: AssetSession; comment: Comment }) {
  const ref = useRef<HTMLDivElement>(null);
  usePinPlacement(ref, session, comment.target);
  const resolved = comment.status === "resolved";
  const text = currentMessage(comment);
  return (
    <div
      ref={ref}
      className={resolved ? "cbubble is-resolved" : "cbubble"}
      role="note"
      aria-label={`${resolved ? "Resolved" : "Sent"} comment: ${text}`}
    >
      <span className="cbubble-ic">
        <Icon name={resolved ? "check" : "sent"} />
      </span>
      <p className="cbubble-text">{text}</p>
    </div>
  );
}

function CommentBox({ session, box }: { session: AssetSession; box: CommentBoxState }) {
  const formRef = useRef<HTMLFormElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const scene = useSelect(session.state, (state) => state.scene);
  const queue = useSelect(session.state, (state) => state.review?.queue ?? null);
  const parts = useSelect(session.state, (state) =>
    box.mode === "new"
      ? state.parts
      : (state.review?.comments.find((entry) => entry.id === box.commentId)?.parts ?? null),
  );
  const view = useMemo(() => viewChip(scene, parts), [scene, parts]);
  const number =
    box.mode === "edit" && box.commentId && queue ? queue.indexOf(box.commentId) + 1 : (queue?.length ?? 0) + 1;

  usePinPlacement(formRef, session, box.target);

  useEffect(() => {
    if (box.mode === "edit") return;
    const frame = requestAnimationFrame(() => textRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [box.mode]);

  useLayoutEffect(() => {
    if (textRef.current) fitHeight(textRef.current, 132);
  }, []);

  useEffect(() => {
    const form = formRef.current;
    if (!form || box.nudge === 0) return;
    form.classList.remove("is-nudge");
    void form.offsetWidth;
    form.classList.add("is-nudge");
    textRef.current?.focus({ preventScroll: true });
  }, [box.nudge]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isSubmitKey(event.nativeEvent)) {
      event.preventDefault();
      void session.submitBox();
    } else if (event.key === "Escape") {
      event.preventDefault();
      session.closeBox();
    }
  };

  const time = timeLabel(box.time, (clip) => clipDisplayName(scene, clip));
  const placeLocked = box.mode === "reopen";
  const removeAndFocus = (chip: "time" | "target" | "followUp") => {
    session.removeBoxChip(chip);
    textRef.current?.focus({ preventScroll: true });
  };
  const chips = [
    time ? (
      <Chip
        key="time"
        icon="clock"
        label={time}
        {...(placeLocked
          ? {}
          : {
              removeLabel: "Remove time",
              onRemove: () => removeAndFocus("time"),
            })}
      />
    ) : box.restPose ? (
      <Chip key="time" icon="clock" label="Rest pose" />
    ) : null,
    box.needsRepick ? (
      <Chip
        key="target"
        icon="alert"
        tone="alert"
        label="Model changed · pick again"
        removeLabel="Remove target"
        onRemove={() => removeAndFocus("target")}
      />
    ) : box.target ? (
      <Chip
        key="target"
        icon={box.target.kind === "region" ? "region" : "pin"}
        label={targetLabel(box.target, box.targetBone)}
        {...(placeLocked ? {} : { removeLabel: "Remove target", onRemove: () => removeAndFocus("target") })}
      />
    ) : null,
    view ? <Chip key="view" icon="layers" label={view.label} tip={view.tip || undefined} /> : null,
    box.followUpRound !== null ? (
      box.mode === "reopen" ? (
        <Chip
          key="follow"
          icon="follow"
          label={`Follow-up · round ${box.followUpRound}`}
          removeLabel="Remove follow-up"
          onRemove={() => removeAndFocus("followUp")}
        />
      ) : (
        <Chip key="follow" icon="follow" label={`Follow-up · round ${box.followUpRound}`} />
      )
    ) : null,
  ].filter((chip) => chip !== null);

  const sendLabel = box.mode === "edit" ? "Save" : "Add to queue";
  return (
    <form
      ref={formRef}
      className="cbox"
      aria-label={`Comment ${number}`}
      data-mode={box.mode}
      onSubmit={(event) => {
        event.preventDefault();
        void session.submitBox();
      }}
    >
      <div className="cbox-top">
        <span className="cbox-n">{number}</span>
        {chips.length > 0 ? <div className="cbox-chips">{chips}</div> : null}
      </div>
      <textarea
        ref={textRef}
        className="cbox-text"
        rows={2}
        value={box.text}
        readOnly={box.busy}
        placeholder={box.mode === "reopen" ? "What still needs to change?" : "What should change?"}
        aria-label="Comment text"
        onChange={(event) => {
          session.setBoxText(event.target.value);
          fitHeight(event.target, 132);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="cbox-foot">
        <IconButton
          small
          icon="trash"
          label={box.mode === "edit" ? "Delete comment" : "Discard"}
          onClick={() => {
            if (box.mode === "edit" && box.commentId) void session.deleteDraft(box.commentId);
            else session.closeBox();
          }}
        />
        <span className="cbox-hint" />
        <Tip label={sendLabel} shortcut="↵">
          <button type="submit" className="cbox-send" aria-label={sendLabel} disabled={!box.text.trim() || box.busy}>
            <Icon name="check" />
          </button>
        </Tip>
      </div>
    </form>
  );
}
