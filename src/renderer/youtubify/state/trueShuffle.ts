// "True shuffle": build a full, uniformly random order of the songs ourselves and hand it to the
// engine as the whole queue, instead of YTM's own shuffle, which only reshuffles the part of the
// queue that happens to be loaded (and never covers long playlists in full).

import type { CollectionPage } from "../ytm/models";
import { getAllCollectionTracks, playlistIdOf, trueShuffle as applyShuffle } from "../ytm/client";
import { engine, shuffled } from "./player";

// Full song list of the collection currently playing, when we started it from a playlist/album
// page: the player bar then shuffles every song instead of only the queue YTM has loaded.
const fullCollections = new Map<string, string[]>();

function fisherYates<T>(input: T[]): T[] {
  const a = [...input];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function rememberCollection(playlistId: string | undefined, videoIds: string[]) {
  if (playlistId && videoIds.length) fullCollections.set(playlistId, videoIds);
}

/** Shuffle a playlist/album: every song, in a fresh random order, starting on a random track. */
export async function trueShuffleCollection(page: CollectionPage): Promise<number> {
  const tracks = await getAllCollectionTracks(page.id, page);
  const videoIds = tracks.map(t => t.videoId).filter(Boolean);
  if (!videoIds.length) return 0;
  rememberCollection(playlistIdOf(page) ?? page.playlistId, videoIds);
  const count = await applyShuffle(fisherYates(videoIds));
  shuffled.value = true;
  return count;
}

/** Shuffle what's playing now: keep the current song first and randomise everything after it. */
export async function trueShuffleCurrent(): Promise<number> {
  const state = engine.value;
  if (!state) return 0;
  const cached = state.playlistId ? fullCollections.get(state.playlistId) : undefined;
  const loaded = (state.queue?.items ?? []).map(item => item.videoId).filter(Boolean);
  const videoIds = cached?.length ? cached : loaded;
  if (videoIds.length < 2) return 0;

  const currentId = state.videoDetails?.id;
  const rest = [...videoIds];
  const at = currentId ? rest.indexOf(currentId) : -1;
  if (at >= 0) rest.splice(at, 1);
  const ordered = at >= 0 && currentId ? [currentId, ...fisherYates(rest)] : fisherYates([...videoIds]);
  const count = await applyShuffle(ordered);
  shuffled.value = true;
  return count;
}
