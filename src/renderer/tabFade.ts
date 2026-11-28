/**
 * Edge fade for the scrolling view-tab rail (views.css `.tabs[data-fade-*]`).
 * The rail has no scrollbar, so a fade on a side with more tabs hidden is the
 * only hint that it scrolls. Only data attributes are written: no layout change.
 */

export interface FadeSides {
    start: boolean;
    end: boolean;
}

/** Which sides have content cut off. `slack` absorbs sub-pixel scroll positions. */
export function overflowSides(scrollLeft: number, scrollWidth: number, clientWidth: number, slack = 1): FadeSides {
    const max = scrollWidth - clientWidth;
    if (max <= slack) {
        return { start: false, end: false };
    }
    const left = Math.abs(scrollLeft);
    return { start: left > slack, end: left < max - slack };
}

function setFlag(el: HTMLElement, name: string, on: boolean): void {
    if (on) {
        if (!el.hasAttribute(name)) {
            el.setAttribute(name, "");
        }
    } else if (el.hasAttribute(name)) {
        el.removeAttribute(name);
    }
}

/** Keeps `data-fade-start` / `data-fade-end` on `rail` current (scroll, resize). */
export function mountOverflowFade(rail: HTMLElement): void {
    const update = (): void => {
        const sides = overflowSides(rail.scrollLeft, rail.scrollWidth, rail.clientWidth);
        setFlag(rail, "data-fade-start", sides.start);
        setFlag(rail, "data-fade-end", sides.end);
    };
    rail.addEventListener("scroll", update, { passive: true });
    if (typeof ResizeObserver === "function") {
        new ResizeObserver(update).observe(rail);
    } else {
        window.addEventListener("resize", update);
    }
    update();
}
