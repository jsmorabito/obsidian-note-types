import { Decoration, EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { Prec, StateEffect } from '@codemirror/state';
import type { Extension, Range } from '@codemirror/state';
import { editorInfoField, editorLivePreviewField } from 'obsidian';
import type { FilteredFileCommandsPlugin } from '../main.ts';
import { noteLinkStyleParts } from '../utils/icon-mask.ts';
import { findLinkRuns, reorderRun } from '../utils/link-runs.ts';
import { refreshNoteLinkStylesEffect } from './note-link-view-plugin.ts';
import { startStackDrag } from './stack-drag.ts';

interface StackDecorations { stacks: DecorationSet; items: DecorationSet }

const stackMark = Decoration.mark({ class: 'ffc-link-stack' });
const gapMark = Decoration.mark({ class: 'ffc-link-stack-gap' });

/** Open, on the way closed, or neither. */
type Motion = 'is-open' | 'is-closing' | false;

/** How long a stack takes to close; matches ffc-stack-close in styles.css. */
const CLOSE_MS = 100;

/**
 * A link's place in its stack is carried on the link itself, not left to CSS
 * sibling selectors: Obsidian may wrap each link in elements of its own.
 */
const itemMark = (stack: number, index: number, size: number, motion: Motion, color?: string): Decoration => Decoration.mark({
  class: ['ffc-link-stack-item', index === 0 && 'is-first', index === size - 1 && 'is-last', motion]
    .filter(Boolean).join(' '),
  // The first link lies on top, each later one under it.
  attributes: {
    'data-ffc-stack': String(stack),
    'data-ffc-index': String(index),
    style: [`z-index: ${size - index}`, `--ffc-stack-rest: ${size - 1}`, ...noteLinkStyleParts(color)].join('; '),
  },
});

/** Which stack is open, by its start position; null closes. */
const setOpenStack = StateEffect.define<number | null>();

/** The closing animation has finished. */
const stackClosed = StateEffect.define<null>();

/**
 * Stacks neighbouring styled note links in Live Preview; CSS fans them out on
 * hover. A stack that the cursor or selection touches is left as plain links
 * so it can be edited. The links keep their own decorations and behaviour:
 * these marks only wrap them.
 */
export function buildNoteLinkStackPlugin(plugin: FilteredFileCommandsPlugin): Extension {
  const sourcePathOf = (view: EditorView): string => view.state.field(editorInfoField, false)?.file?.path ?? '';
  const typedIn = (sourcePath: string) => (target: string): boolean => {
    const dest = plugin.app.metadataCache.getFirstLinkpathDest(target, sourcePath);
    return !!dest && plugin.styledNotePaths.has(dest.path);
  };

  /** Rewrite the stack starting at `stack` with one link moved; a no-op if it has changed since. */
  const moveLink = (view: EditorView, stack: number, from: number, to: number): void => {
    if (stack > view.state.doc.length) return;
    const line = view.state.doc.lineAt(stack);
    const run = findLinkRuns(line.text, typedIn(sourcePathOf(view))).find((r) => line.from + r[0].from === stack);
    if (!run || !run[from] || !run[to]) return;
    view.dispatch({
      changes: { from: stack, to: line.from + run[run.length - 1].to, insert: reorderRun(line.text, run, from, to) },
      userEvent: 'move.drop',
    });
  };

  const build = (view: EditorView, openAt: number | null, closingAt: number | null): StackDecorations => {
    const none = { stacks: Decoration.none, items: Decoration.none };
    if (!plugin.settings.stackNoteLinks || !view.state.field(editorLivePreviewField, false)) return none;
    if (plugin.styledNoteBasenames.size === 0) return none;

    const sourcePath = sourcePathOf(view);
    const isTyped = typedIn(sourcePath);
    const inCode = (pos: number): boolean => /code/i.test(syntaxTree(view.state).resolveInner(pos, 1).name);

    const stacks: Range<Decoration>[] = [];
    const items: Range<Decoration>[] = [];
    let lastLine = 0;
    for (const visible of view.visibleRanges) {
      const last = view.state.doc.lineAt(visible.to).number;
      for (let n = Math.max(lastLine + 1, view.state.doc.lineAt(visible.from).number); n <= last; n++) {
        lastLine = n;
        const line = view.state.doc.line(n);
        for (const run of findLinkRuns(line.text, isTyped)) {
          const from = line.from + run[0].from;
          const to = line.from + run[run.length - 1].to;
          if (view.state.selection.ranges.some((r) => r.from <= to && r.to >= from)) continue;
          if (inCode(from)) continue;
          stacks.push(stackMark.range(from, to));
          run.forEach((link, i) => {
            const mark = itemMark(from, i, run.length, from === openAt ? 'is-open' : from === closingAt && 'is-closing', plugin.noteLinkStyle(link.target, sourcePath).color);
            items.push(mark.range(line.from + link.from, line.from + link.to));
            const next = run[i + 1];
            if (next && next.from > link.to) items.push(gapMark.range(line.from + link.to, line.from + next.from));
          });
        }
      }
    }
    return { stacks: Decoration.set(stacks), items: Decoration.set(items) };
  };

  const state = ViewPlugin.fromClass(
    class {
      value: StackDecorations;
      private openAt: number | null = null;
      private closingAt: number | null = null;
      private closeTimer = 0;
      private stopTracking: (() => void) | null = null;
      private stopDrag: (() => void) | null = null;
      private touch: { x: number; y: number } | null = null;
      private lastTouch = 0;
      private readonly win: Window;

      constructor(private view: EditorView) {
        this.value = build(view, null, null);
        // On the window, in the capture phase: ahead of Obsidian's own tap handling.
        this.win = view.dom.ownerDocument.defaultView ?? window;
        this.win.addEventListener('mousedown', this.mouseDown, true);
        this.win.addEventListener('touchstart', this.touchStart, { capture: true, passive: true });
        this.win.addEventListener('touchend', this.touchEnd, { capture: true, passive: false });
      }

      /**
       * Obsidian's editor handler claims a press on a link, to drag the link
       * itself, before any handler added here would run. Preventing the default
       * this early stops that drag and keeps the cursor out of the stack.
       */
      private readonly mouseDown = (event: MouseEvent): void => {
        const item = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('.ffc-link-stack-item');
        if (item && this.view.contentDOM.contains(item) && this.press(event, item)) event.preventDefault();
      };

      private readonly touchStart = (event: TouchEvent): void => {
        this.lastTouch = Date.now();
        const point = event.touches[0];
        this.touch = point && event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null;
      };

      /** The first tap on a closed stack only opens it, so no link is opened from a sliver that is about to move. */
      private readonly touchEnd = (event: TouchEvent): void => {
        this.lastTouch = Date.now();
        const start = this.touch;
        const point = event.changedTouches[0];
        this.touch = null;
        if (!start || !point || Math.hypot(point.clientX - start.x, point.clientY - start.y) > 10) return;
        const item = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('.ffc-link-stack-item');
        if (!item || !this.view.dom.contains(item) || item.classList.contains('is-open')) return;
        event.preventDefault();
        event.stopPropagation();
        this.open(Number(item.dataset.ffcStack));
      };

      /** Whichever stack stops being open animates closed, then drops the class. */
      private setOpen(next: number | null): void {
        if (this.openAt !== null && this.openAt !== next) {
          this.closingAt = this.openAt;
          this.win.clearTimeout(this.closeTimer);
          this.closeTimer = this.win.setTimeout(() => this.view.dispatch({ effects: stackClosed.of(null) }), CLOSE_MS);
        }
        if (this.closingAt === next) this.closingAt = null;
        this.openAt = next;
      }

      /** A plain press on a card may become a drag; a click still reaches Obsidian and opens the link. */
      press(event: MouseEvent, item: HTMLElement): boolean {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
        if (Date.now() - this.lastTouch < 800 || this.view.state.readOnly) return false;
        const stack = Number(item.dataset.ffcStack);
        const index = Number(item.dataset.ffcIndex);
        this.stopDrag?.();
        this.stopDrag = startStackDrag({
          root: this.view.contentDOM,
          stack,
          index,
          start: event,
          onDrop: (to) => moveLink(this.view, stack, index, to),
          onEnd: () => { this.stopDrag = null; },
        });
        return true;
      }

      update(update: ViewUpdate): void {
        let forced = false;
        if (this.openAt !== null) this.openAt = update.changes.mapPos(this.openAt);
        if (this.closingAt !== null) this.closingAt = update.changes.mapPos(this.closingAt);
        for (const effect of update.transactions.flatMap((tr) => tr.effects)) {
          if (effect.is(refreshNoteLinkStylesEffect)) forced = true;
          if (effect.is(setOpenStack)) { this.setOpen(effect.value); forced = true; }
          if (effect.is(stackClosed)) { this.closingAt = null; forced = true; }
        }
        const modeChanged = update.startState.field(editorLivePreviewField, false)
          !== update.state.field(editorLivePreviewField, false);
        if (forced || modeChanged || update.docChanged || update.viewportChanged || update.selectionSet) {
          this.value = build(update.view, this.openAt, this.closingAt);
        }
      }

      /**
       * Opening a stack near the end of a line can wrap it out from under the
       * pointer, so `:hover` alone would open and close it forever. The stack
       * stays open until the pointer leaves the area it covered before and
       * after opening. This goes through a transaction because CodeMirror
       * reverts classes set directly on its DOM.
       */
      open(stack: number): void {
        const rects = (): DOMRect[] => Array.from(
          this.view.contentDOM.querySelectorAll(`.ffc-link-stack-item[data-ffc-stack="${stack}"]`),
          (el) => el.getBoundingClientRect(),
        );
        const closed = rects();
        const doc = this.view.dom.ownerDocument;
        this.stopTracking?.();
        const covers = (event: MouseEvent): boolean => {
          const covered = [...closed, ...rects()];
          return event.clientX >= Math.min(...covered.map((r) => r.left))
            && event.clientX <= Math.max(...covered.map((r) => r.right))
            && event.clientY >= Math.min(...covered.map((r) => r.top))
            && event.clientY <= Math.max(...covered.map((r) => r.bottom));
        };
        const move = (event: MouseEvent): void => {
          if (this.stopDrag || covers(event)) return;
          this.stopTracking?.();
          this.view.dispatch({ effects: setOpenStack.of(null) });
        };
        this.stopTracking = () => {
          doc.removeEventListener('mousemove', move);
          // A tap elsewhere closes too: touch screens send no mousemove.
          doc.removeEventListener('pointerdown', move, true);
          this.stopTracking = null;
        };
        doc.addEventListener('pointerdown', move, true);
        doc.addEventListener('mousemove', move);
        this.view.dispatch({ effects: setOpenStack.of(stack) });
      }

      destroy(): void {
        this.stopDrag?.();
        this.stopTracking?.();
        this.win.clearTimeout(this.closeTimer);
        this.win.removeEventListener('mousedown', this.mouseDown, true);
        this.win.removeEventListener('touchstart', this.touchStart, true);
        this.win.removeEventListener('touchend', this.touchEnd, true);
      }
    },
  );

  const hover = EditorView.domEventHandlers({
    mouseover: (event, view) => {
      // A held button means a selection is being dragged; opening would move the text under it.
      if (event.buttons !== 0) return false;
      const item = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('.ffc-link-stack-item');
      if (item && !item.classList.contains('is-open')) view.plugin(state)?.open(Number(item.dataset.ffcStack));
      return false;
    },
  });

  // Lowest precedence wraps outermost, and of two such sources the later one is
  // further out: each item holds one link's spans, the stack holds the items.
  return [
    state,
    hover,
    Prec.lowest(EditorView.decorations.of((view) => view.plugin(state)?.value.items ?? Decoration.none)),
    Prec.lowest(EditorView.decorations.of((view) => view.plugin(state)?.value.stacks ?? Decoration.none)),
  ];
}
