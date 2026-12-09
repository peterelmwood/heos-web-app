/** Kid filtering and adult annotation for browse, search and queue responses. */

/**
 * Keep only what a kid may see. Blocked items are dropped and counted; items
 * still waiting on a catalogue lookup are dropped, counted and looked up in
 * the background (never awaited), so the next request sees the verdict.
 */
export function filterForKid(items, content) {
  const kept = [];
  const checking = [];
  let hidden = 0;
  for (const item of items ?? []) {
    const status = content.kidStatus(item);
    if (status === 'allowed') kept.push(item);
    else if (status === 'checking') checking.push(item);
    else hidden += 1;
  }
  if (checking.length) content.check(checking, { priority: 'kid' });
  return { items: kept, hidden, checking: checking.length };
}

const isSong = (item) => item?.type === 'song' || item?.type === undefined;
const isAnnotated = (item) => isSong(item) || item?.type === 'album' || item?.type === 'station';

/** Add `rating`, `approvalKey` and `kidApproved` to copies of the items; nothing is looked up. */
export function annotateForAdult(items, content) {
  return (items ?? []).map((item) => {
    const copy = { ...item };
    if (isSong(item)) copy.rating = content.rating(item);
    if (isAnnotated(item)) {
      copy.approvalKey = content.approvalKeyFor(item);
      copy.kidApproved = content.hasApproval(copy.approvalKey);
    }
    return copy;
  });
}

/** Shape a browse/search/queue result for whoever is asking. */
export function presentList(result, { kid, content, raw = false }) {
  if (!kid) return { ...result, items: annotateForAdult(result.items, content) };
  const { items, hidden, checking } = filterForKid(result.items, content);
  return { ...result, items, hidden, checking, ...(raw ? { rawReturned: result.items?.length ?? 0 } : {}) };
}
