"use client";

import { useRef, type TouchEvent, type MouseEvent } from "react";

interface SwipeOrigin {
  x: number;
  y: number;
  time: number;
  id: number;
}
const inactive =
  "button, a, input, select, textarea, [contenteditable=true], [data-no-swipe]";

/** One intentional horizontal gesture. Leave vertical scroll, zoom, native
 * controls and screen-reader generated clicks alone. Buttons remain available. */
export function useReadingSwipe(
  onMove: (delta: -1 | 1) => void,
  enabled = true,
) {
  const origin = useRef<SwipeOrigin | null>(null);
  const swallow = useRef(0);
  const cancel = () => {
    origin.current = null;
  };
  return {
    onTouchStart(event: TouchEvent<HTMLElement>) {
      cancel();
      swallow.current = 0;
      if (
        !enabled ||
        (window.visualViewport && window.visualViewport.scale > 1.05) ||
        event.touches.length !== 1 ||
        !(event.target instanceof Element) ||
        event.target.closest(inactive)
      )
        return;
      const t = event.touches[0];
      // Leave the OS back gesture at the edge of the screen.
      if (t.clientX < 20 || t.clientX > window.innerWidth - 20) return;
      origin.current = {
        x: t.clientX,
        y: t.clientY,
        time: event.timeStamp,
        id: t.identifier,
      };
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      const start = origin.current;
      if (!start) return;
      if (event.touches.length !== 1) return cancel();
      const t = event.touches[0];
      const dy = Math.abs(t.clientY - start.y);
      if (dy > 16 && dy > Math.abs(t.clientX - start.x)) cancel();
    },
    onTouchCancel: cancel,
    onTouchEnd(event: TouchEvent<HTMLElement>) {
      const start = origin.current;
      cancel();
      if (
        !enabled ||
        !start ||
        event.touches.length !== 0 ||
        event.changedTouches.length !== 1
      )
        return;
      const t = event.changedTouches[0];
      const dx = t.clientX - start.x,
        dy = t.clientY - start.y;
      if (
        t.identifier !== start.id ||
        event.timeStamp - start.time > 850 ||
        Math.abs(dx) < 48 ||
        Math.abs(dx) < 2 * Math.abs(dy)
      )
        return;
      if (window.getSelection()?.type === "Range") return;
      swallow.current = event.timeStamp + 425;
      onMove(dx < 0 ? 1 : -1);
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if (event.detail !== 0 && event.timeStamp < swallow.current) {
        event.preventDefault();
        event.stopPropagation();
      }
      swallow.current = 0;
    },
  };
}
