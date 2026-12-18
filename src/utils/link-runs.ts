export interface LinkSpan { from: number; to: number; target: string }

/** Between two links of a stack: spaces or tabs, with at most one comma. */
const GAP = /^[ \t]*,?[ \t]*$/;

/**
 * Groups the wikilinks of one line into runs of two or more neighbouring typed
 * links. An embed or an untyped link ends a run. Offsets are relative to `text`.
 */
export function findLinkRuns(text: string, isTyped: (target: string) => boolean): LinkSpan[][] {
  const re = /(!?)\[\[([^\]|#\n]+)(?:[|#][^\]\n]*)?\]\]/g;
  const runs: LinkSpan[][] = [];
  let run: LinkSpan[] = [];
  const flush = (): void => {
    if (run.length > 1) runs.push(run);
    run = [];
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const target = m[2].trim();
    if (m[1] || !isTyped(target)) { flush(); continue; }
    const prev = run[run.length - 1];
    if (prev && !GAP.test(text.slice(prev.to, m.index))) flush();
    run.push({ from: m.index, to: m.index + m[0].length, target });
  }
  flush();
  return runs;
}

/**
 * The text of a run (from its first link to its last) with one link moved from
 * index `from` to index `to`. The separators keep their places.
 */
export function reorderRun(text: string, run: LinkSpan[], from: number, to: number): string {
  const links = run.map((l) => text.slice(l.from, l.to));
  links.splice(to, 0, ...links.splice(from, 1));
  return links.map((link, i) => {
    const next = run[i + 1];
    return next ? link + text.slice(run[i].to, next.from) : link;
  }).join('');
}
