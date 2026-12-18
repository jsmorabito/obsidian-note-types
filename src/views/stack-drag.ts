/**
 * Dragging one card of an open stack onto another. The pointer is tracked on
 * the document and the drop position is drawn as an overlay, so the editor is
 * not redrawn until the drop.
 */

/** Pointer travel, in pixels, before a press counts as a drag rather than a click. */
const DRAG_THRESHOLD = 5;

interface StackDragOptions {
  root: HTMLElement;
  stack: number;
  index: number;
  start: MouseEvent;
  onDrop: (to: number) => void;
  onEnd: () => void;
}

/** Returns a function that cancels the drag. */
export function startStackDrag({ root, stack, index, start, onDrop, onEnd }: StackDragOptions): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView ?? window;
  let dragging = false;
  let target: number | null = null;
  let marker: HTMLElement | null = null;

  const cardAt = (x: number, y: number): HTMLElement | null => {
    const card = doc.elementFromPoint(x, y)?.closest<HTMLElement>('.ffc-link-stack-item') ?? null;
    return card && root.contains(card) && card.dataset.ffcStack === String(stack) ? card : null;
  };

  const move = (event: MouseEvent): void => {
    if (!dragging) {
      if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < DRAG_THRESHOLD) return;
      dragging = true;
      doc.body.classList.add('ffc-stack-dragging');
      marker = doc.body.createDiv({ cls: 'ffc-stack-drop-marker' });
    }
    const card = cardAt(event.clientX, event.clientY);
    const over = card ? Number(card.dataset.ffcIndex) : null;
    target = over === index ? null : over;
    if (!marker) return;
    if (!card || target === null) { marker.hide(); return; }
    // Moving left lands before the card under the pointer, moving right after it.
    const rect = card.getBoundingClientRect();
    marker.setCssStyles({
      left: `${(target < index ? rect.left : rect.right) - 1}px`,
      top: `${rect.top}px`,
      height: `${rect.height}px`,
    });
    marker.show();
  };

  const stop = (): void => {
    doc.removeEventListener('mousemove', move);
    doc.removeEventListener('mouseup', up);
    doc.removeEventListener('keydown', key, true);
    win.removeEventListener('blur', stop);
    doc.body.classList.remove('ffc-stack-dragging');
    marker?.remove();
    onEnd();
  };

  /** The click that follows a drag would open whatever link it lands on. */
  const swallowClick = (): void => {
    const swallow = (event: MouseEvent): void => { event.stopPropagation(); event.preventDefault(); };
    win.addEventListener('click', swallow, true);
    win.setTimeout(() => win.removeEventListener('click', swallow, true), 0);
  };

  const up = (): void => {
    const to = target;
    if (dragging) swallowClick();
    stop();
    if (dragging && to !== null) onDrop(to);
  };

  const key = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !dragging) return;
    event.preventDefault();
    event.stopPropagation();
    target = null;
    marker?.hide();
    // Keep listening for the release, so its click is swallowed too.
    doc.removeEventListener('mousemove', move);
  };

  doc.addEventListener('mousemove', move);
  doc.addEventListener('mouseup', up);
  doc.addEventListener('keydown', key, true);
  win.addEventListener('blur', stop);
  return stop;
}
