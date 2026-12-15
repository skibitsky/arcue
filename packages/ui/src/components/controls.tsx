import { Tooltip } from "radix-ui";
import type { ComponentProps, FocusEvent, PointerEvent, ReactElement, ReactNode } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import type { IconName } from "./Icon";
import { Icon } from "./Icon";

export type TipSide = "top" | "bottom" | "left" | "right";

/** A tooltip with the control's name and, when it has them, its shortcuts. */
export function Tip({
  label,
  shortcut,
  side = "top",
  children,
}: {
  label: ReactNode;
  shortcut?: string | readonly string[] | undefined;
  side?: TipSide;
  children: ReactElement;
}) {
  const shortcuts = typeof shortcut === "string" ? [shortcut] : (shortcut ?? []);
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="tip" side={side} sideOffset={8} collisionPadding={6}>
          <span>{label}</span>
          {shortcuts.map((key) => (key ? <kbd key={key}>{key}</kbd> : null))}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/**
 * Keeps the tooltip of a menu's trigger closed when the menu closes and focuses the trigger again, so it opens only on
 * hover and keyboard focus. Pass `onFocus` to the trigger and `onCloseAutoFocus` to the menu's content. The tooltip
 * does not open on a focus event whose default was prevented.
 */
/**
 * Submenus of one menu that open the moment the pointer reaches their row, where a submenu otherwise waits a tenth of a
 * second. One on its way into the open submenu still keeps that one open. Spread `sub(name)` on the submenu and
 * `trigger(name)` on its row, and call `reset` when the menu closes.
 */
export function useInstantSubmenus<Name extends string>() {
  const [open, setOpen] = useState<Name | null>(null);
  return {
    sub: (name: Name) => ({
      open: open === name,
      onOpenChange: (next: boolean) => setOpen((current) => (next ? name : current === name ? null : current)),
    }),
    trigger: (name: Name) => ({
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        if (event.pointerType !== "mouse" || open === name || event.currentTarget.hasAttribute("data-disabled")) return;
        queueMicrotask(() => {
          if (!event.defaultPrevented) setOpen(name);
        });
      },
    }),
    reset: () => setOpen(null),
  };
}

export function useQuietFocusReturn() {
  const returning = useRef(false);
  return {
    onFocus: (event: FocusEvent) => {
      if (returning.current) event.preventDefault();
    },
    onCloseAutoFocus: () => {
      returning.current = true;
      queueMicrotask(() => {
        returning.current = false;
      });
    },
  };
}

interface IconButtonProps extends Omit<ComponentProps<"button">, "children"> {
  icon: IconName;
  label: string;
  shortcut?: string | undefined;
  tipSide?: TipSide;
  pressed?: boolean;
  small?: boolean;
  /** Why the button does nothing now. It shows dimmed with this as its tooltip, which a disabled button could not show. */
  unavailable?: string | undefined;
}

export function IconButton({
  icon,
  label,
  shortcut,
  tipSide,
  pressed,
  small,
  unavailable,
  className,
  onClick,
  ...rest
}: IconButtonProps) {
  const classes = ["ibtn", small ? "ibtn-sm" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <Tip label={unavailable ?? label} shortcut={unavailable ? undefined : shortcut} side={tipSide ?? "top"}>
      <button
        type="button"
        className={classes}
        aria-label={label}
        aria-pressed={pressed}
        aria-disabled={unavailable ? true : undefined}
        onClick={unavailable ? undefined : onClick}
        {...rest}
      >
        <Icon name={icon} />
      </button>
    </Tip>
  );
}

export function Chip({
  icon,
  label,
  tip,
  onRemove,
  removeLabel,
  tone,
  small,
}: {
  icon?: IconName;
  label: string;
  /** A tooltip for the whole chip. */
  tip?: string;
  onRemove?: () => void;
  removeLabel?: string;
  tone?: "alert";
  small?: boolean;
}) {
  const classes = ["chip", small ? "chip-sm" : "", onRemove ? "" : "chip-static", tone ? `chip-${tone}` : ""]
    .filter(Boolean)
    .join(" ");
  const chip = (
    <span className={classes}>
      {icon ? <Icon name={icon} /> : null}
      <span>{label}</span>
      {onRemove && removeLabel ? (
        <Tip label={removeLabel}>
          <button type="button" className="chip-x" aria-label={removeLabel} onClick={onRemove}>
            <Icon name="trash" />
          </button>
        </Tip>
      ) : null}
    </span>
  );
  return tip ? <Tip label={tip}>{chip}</Tip> : chip;
}

/**
 * The pressed look of a segmented group, which slides from one pressed button to the next. Render it first in the
 * group, which it measures on every render of its parent.
 */
export function SegmentThumb() {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (ref.current) placeThumb(ref.current);
  });
  useLayoutEffect(() => {
    const thumb = ref.current;
    const group = thumb?.parentElement;
    if (!thumb || !group) return;
    const settle = () => {
      void thumb.offsetWidth;
      thumb.dataset.ready = "";
    };
    settle();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      delete thumb.dataset.ready;
      placeThumb(thumb);
      settle();
    });
    observer.observe(group);
    return () => observer.disconnect();
  }, []);
  return <span ref={ref} className="seg-thumb" aria-hidden="true" />;
}

function placeThumb(thumb: HTMLElement): void {
  const group = thumb.parentElement;
  const pressed = group?.querySelector<HTMLElement>(':scope > [aria-pressed="true"]');
  if (!group || !pressed) {
    thumb.dataset.off = "";
    return;
  }
  delete thumb.dataset.off;
  const outer = group.getBoundingClientRect();
  const inner = pressed.getBoundingClientRect();
  thumb.style.translate = `${inner.left - outer.left - group.clientLeft}px ${inner.top - outer.top - group.clientTop}px`;
  thumb.style.width = `${inner.width}px`;
  thumb.style.height = `${inner.height}px`;
}

/** Grows a text field with its content, up to `max` pixels. */
export function fitHeight(field: HTMLTextAreaElement, max: number): void {
  field.style.height = "auto";
  field.style.height = `${Math.min(field.scrollHeight, max)}px`;
}
