// Pure shuffle helpers (no Vue/Electron imports, so shuffleOrder.test.ts can run them in plain Node)

export function fisherYates<T>(input: T[]): T[] {
  const a = [...input];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Player-bar shuffle: the current song first, then the songs after it in random order, each once.
 * Songs before `selectedIndex` already played and are left out (they stay as history in the queue).
 */
export function shuffleUpcoming(videoIds: string[], selectedIndex: number, currentId?: string): string[] {
  const from = Math.max(0, selectedIndex);
  const played = new Set(videoIds.slice(0, from));
  const pool = [...new Set(videoIds.slice(from))].filter(v => v === currentId || !played.has(v));
  return shuffleKeepingCurrent(pool, currentId);
}

/** Every id once in random order; `currentId` stays first when it's in the list. */
export function shuffleKeepingCurrent(videoIds: string[], currentId?: string): string[] {
  const at = currentId ? videoIds.indexOf(currentId) : -1;
  if (at < 0) return fisherYates(videoIds);
  return [currentId!, ...fisherYates(videoIds.filter((_, i) => i !== at))];
}
