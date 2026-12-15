// "True shuffle": build a full, uniformly random order of the songs ourselves and hand it to the
// engine as the whole queue, instead of YTM's own shuffle, which only reshuffles the part of the
// queue that happens to be loaded (and never covers long playlists in full).

import { ref } from "vue";
import type { CollectionPage } from "../ytm/models";
import { getAllCollectionTracks, trueShuffle as applyShuffle, vibeGuestSink } from "../ytm/client";
import { engine, shuffled } from "./player";
import { fisherYates, shuffleUpcoming } from "./shuffleOrder";

// A shuffle can take seconds on long playlists; both shuffle buttons stay disabled meanwhile so
// a second click can't start a parallel run that fights over the queue
export const shuffling = ref(false);

// Returns the number of songs queued, 0 when the caller should fall back to YTM's own shuffle, or
// -1 when there's nothing to do (already shuffling, or no songs left after the current one)
async function run(build: () => Promise<string[] | null>): Promise<number> {
  if (shuffling.value) return -1;
  shuffling.value = true;
  try {
    const videoIds = await build();
    if (!videoIds) return -1;
    if (!videoIds.length) return 0;
    const count = await applyShuffle(videoIds);
    shuffled.value = true;
    return count;
  } finally {
    shuffling.value = false;
  }
}

/** Shuffle a playlist/album: every song, in a fresh random order, starting on a random track. */
export const trueShuffleCollection = (page: CollectionPage) =>
  run(async () => fisherYates((await getAllCollectionTracks(page.id, page)).map(t => t.videoId).filter(Boolean)));

/** Shuffle what's playing now: keep the current song and randomise the songs after it (played ones stay history). */
export const trueShuffleCurrent = () =>
  run(async () => {
    // A Vibe guest only sees part of the host's queue: the host shuffles its own
    if (vibeGuestSink) {
      vibeGuestSink({ t: "cmd", cmd: "shuffle" });
      return null;
    }
    const queue = engine.value?.queue;
    if (!queue?.items.length) return [];
    const ordered = shuffleUpcoming(queue.items.map(item => item.videoId).filter(Boolean), queue.selectedItemIndex, engine.value?.videoDetails?.id);
    return ordered.length < 2 ? null : ordered;
  });
