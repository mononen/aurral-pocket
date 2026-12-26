import { TrackPlayer } from "react-native-nitro-player";
import { IS_IOS } from "@/constants/platform";
import { getServerUrl } from "@/lib/api/client";
import { getMixInfo, type MixInfo } from "@/lib/api/mix";
import { MAX_BLEND_DURATION_MS } from "@/lib/automix/analysis";
import {
  planTransition,
  type TrackMix,
  type TransitionRecipe,
} from "@/lib/automix/planner";
import { onCachedFilesChange, streamHasRoom } from "@/lib/offline/audio-cache";
import { downloadHold } from "@/lib/offline/download";
import {
  cachedStem,
  clearStems,
  fetchStem,
  trimStems,
  type Stem,
} from "@/lib/offline/stem-cache";
import {
  levelFor,
  playsAtFullVolume,
  shownTrackLevel,
} from "@/lib/player/levelling";
import { onLoudnessMeasured } from "@/lib/player/loudness";
import {
  getPlaybackSettings,
  onPlaybackSettingsChange,
  playbackSettingsReady,
  type PlaybackSettings,
} from "@/lib/player/playback-settings";
import { notePlayer } from "@/lib/player/player-log";
import {
  currentPosition,
  entryIdOf,
  player,
  trackAfter,
} from "@/lib/player/player-state";
import { onSleepTimerChange, sleepsAtEndOf } from "@/lib/player/sleep-timer";
import {
  libraryIdsOf,
  queueEntryId,
  type PlayerTrack,
} from "@/lib/player/track-item";
import {
  localFilePath,
  onEngineTracksUpdated,
  transcodeFor,
} from "@/lib/player/track-sources";
import { serverListsFeature } from "@/lib/server-health";

/*
 * Blend. Near a track's end, when Aurral has analyzed it and the next track,
 * the engine is armed with a plan to mix the two. The engine renders it from
 * files on the phone. Nothing here runs a transition: a skip, a seek or a pause
 * cancels it in the engine, and the next call here arms it again.
 */

const PENDING_MIX_MS = 10 * 60_000;
/**
 * Seconds ahead of an overlap from which its plan stands: the engine mixes a
 * second or so ahead of what's heard, and reports where it is once a second.
 */
const OVERLAP_MARGIN_SEC = 3;

type Cached = { info: MixInfo | null; expires: number };
const mixInfos = new Map<string, Cached>();

/** The plan the engine holds, so a call during its overlap leaves it be. */
let armedPlan: {
  outgoingId: string;
  incomingId: string;
  recipe: TransitionRecipe;
} | null = null;

/** Set from sending a plan on, until the engine is told to drop it. */
let engineMayHold = false;

/** Replaced by every call, so a call that was passed over stops waiting. */
let current: AbortController | null = null;

async function mixInfoOf(item: PlayerTrack): Promise<MixInfo | null> {
  const ids = libraryIdsOf(item.streamPath);
  if (!ids) return null;
  const key = `${getServerUrl()}|${ids.libraryAlbumId}/${ids.libraryTrackId}`;
  const cached = mixInfos.get(key);
  if (cached && cached.expires > Date.now()) return cached.info;
  const info = await getMixInfo(ids.libraryAlbumId, ids.libraryTrackId);
  mixInfos.set(key, {
    info,
    expires: info ? Infinity : Date.now() + PENDING_MIX_MS,
  });
  return info;
}

/** Resolves with B's file on the phone, or null when the wait is abandoned. */
function waitForFile(
  item: PlayerTrack,
  signal: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve) => {
    const path = localFilePath(item);
    if (path || signal.aborted) return resolve(path);
    const stop = onCachedFilesChange(() => {
      const found = localFilePath(item);
      if (found) done(found);
    });
    const abandon = () => done(null);
    const done = (result: string | null) => {
      stop();
      signal.removeEventListener("abort", abandon);
      resolve(result);
    };
    signal.addEventListener("abort", abandon);
  });
}

/**
 * A stem's path, fetched unless the phone has it, once the playing song's
 * stream can spare the connection.
 */
async function stemPath(
  info: MixInfo,
  stem: Stem,
  signal: AbortSignal,
): Promise<string> {
  const cached = cachedStem(info, stem);
  if (cached) return cached;
  if (downloadHold() !== null) throw new Error("downloads are on hold");
  await streamHasRoom(signal);
  if (signal.aborted) throw new Error("passed over");
  return fetchStem(info, stem);
}

/** Aurral doesn't analyze longer ones. */
const isTooLong = (item: PlayerTrack) =>
  item.duration * 1000 > MAX_BLEND_DURATION_MS;

/** Has the engine drop what it holds, if it may hold anything. */
async function dropEnginePlan(): Promise<void> {
  if (!engineMayHold) return;
  engineMayHold = false;
  await TrackPlayer.cancelBlend().catch(() => {});
}

/**
 * Arms the engine to mix the playing track into the next one, or leaves it
 * disarmed. Called whenever what plays or what follows may have changed.
 */
export async function prepareBlend(): Promise<void> {
  current?.abort();
  if (!IS_IOS || !getPlaybackSettings().blend) {
    // Turned off, the engine drops its plan by itself.
    armedPlan = null;
    engineMayHold = false;
    return;
  }
  const run = new AbortController();
  current = run;
  const { signal } = run;

  const outgoing = player.displayedTrack;
  const incoming = outgoing && trackAfter(outgoing);
  const held = armedPlan;
  armedPlan = null;
  // Cancelling inside the overlap would cut the mix that is playing.
  if (
    held &&
    outgoing &&
    incoming &&
    held.outgoingId === queueEntryId(outgoing) &&
    held.incomingId === queueEntryId(incoming) &&
    currentPosition() >= held.recipe.outgoingStartSec - OVERLAP_MARGIN_SEC
  ) {
    armedPlan = held;
    return;
  }
  await dropEnginePlan();
  if (
    player.playbackState !== "playing" ||
    player.casting ||
    player.repeatMode === "one" ||
    !serverListsFeature("automix") ||
    !outgoing ||
    !incoming ||
    outgoing.isPreview ||
    incoming.isPreview ||
    isTooLong(outgoing) ||
    isTooLong(incoming) ||
    sleepsAtEndOf(queueEntryId(outgoing)) ||
    !playsAtFullVolume() ||
    !libraryIdsOf(outgoing.streamPath) ||
    !libraryIdsOf(incoming.streamPath)
  ) {
    return;
  }
  const outgoingId = queueEntryId(outgoing);
  const incomingId = queueEntryId(incoming);
  const stale = () =>
    signal.aborted ||
    entryIdOf(player.displayedTrack) !== outgoingId ||
    (player.displayedTrack && trackAfter(player.displayedTrack)
      ? queueEntryId(trackAfter(player.displayedTrack)!)
      : null) !== incomingId;

  try {
    const [outgoingInfo, incomingInfo] = await Promise.all([
      mixInfoOf(outgoing),
      mixInfoOf(incoming),
    ]);
    if (!outgoingInfo || !incomingInfo || stale()) return;
    const incomingFile = await waitForFile(incoming, signal);
    if (!incomingFile || stale()) return;

    const stemsWanted =
      outgoingInfo.stems !== null &&
      incomingInfo.stems !== null &&
      transcodeFor(outgoing) === undefined &&
      transcodeFor(incoming) === undefined;
    const mix = (
      item: PlayerTrack,
      info: MixInfo,
      hasStems: boolean,
    ): TrackMix => ({
      analysis: info.analysis,
      durationSec:
        (item === outgoing ? player.progressSnapshot.duration : 0) ||
        item.duration ||
        info.analysis.durationSec,
      hasStems,
    });
    const plan = (hasStems: boolean) =>
      planTransition({
        outgoing: mix(outgoing, outgoingInfo, hasStems),
        incoming: mix(incoming, incomingInfo, hasStems),
        nowSec: currentPosition(),
      });

    let recipe: TransitionRecipe = plan(stemsWanted);
    if (recipe.kind === "gapless") return;
    const files: Record<string, string> = { incoming: incomingFile };
    if (recipe.usesStems) {
      const stems: Record<string, string> = {};
      try {
        // One at a time, each once the stream has room for it.
        for (const [layer, info, stem] of [
          ["outgoingVocals", outgoingInfo, "vocals"],
          ["outgoingDrums", outgoingInfo, "drums"],
          ["incomingVocals", incomingInfo, "vocals"],
          ["incomingDrums", incomingInfo, "drums"],
        ] as const) {
          stems[layer] = await stemPath(info, stem, signal);
        }
        Object.assign(files, stems);
        trimStems(Object.values(stems));
      } catch (error) {
        if (stale()) return;
        notePlayer(`blend goes without stems: ${messageOf(error)}`);
      }
      if (stale()) return;
      // The song played on during the downloads.
      recipe = plan(files.outgoingVocals !== undefined);
      if (recipe.kind === "gapless") return;
    }

    engineMayHold = true;
    const armed = await TrackPlayer.armBlend(
      JSON.stringify({
        outgoingId,
        incomingId,
        recipe,
        incomingLevelScale: levelFor(incoming) / shownTrackLevel(),
        files,
      }),
    );
    // The call that replaced this one has had the engine drop it.
    if (signal.aborted) return;
    if (armed) armedPlan = { outgoingId, incomingId, recipe };
    else notePlayer("blend not armed");
  } catch (error) {
    notePlayer(`blend failed: ${messageOf(error)}`);
  }
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Prepares a Blend anew after a change the engine drops the last one at. */
export function replanBlend(): Promise<void> {
  armedPlan = null;
  return prepareBlend();
}

/** Follow what a Blend depends on outside the queue. Called once. */
export function wireBlend(): void {
  if (!IS_IOS) return;
  // The engine starts with Blend off.
  let on = false;
  let settings = getPlaybackSettings();
  const follow = (next: PlaybackSettings) => {
    const levelsAnew =
      next.levelLoudTracks !== settings.levelLoudTracks ||
      next.turnUpQuietTracks !== settings.turnUpQuietTracks;
    settings = next;
    if (next.blend !== on) {
      on = next.blend;
      void TrackPlayer.setBlendEnabled(on).catch(() => {});
      if (!on) {
        mixInfos.clear();
        clearStems();
      }
    } else if (!levelsAnew) return;
    void prepareBlend();
  };
  onPlaybackSettingsChange(follow);
  void playbackSettingsReady().then(() => follow(getPlaybackSettings()));
  onSleepTimerChange(() => void prepareBlend());
  onLoudnessMeasured((streamPath) => {
    const { displayedTrack: shown } = player;
    const next = shown && trackAfter(shown);
    if ([shown?.streamPath, next?.streamPath].includes(streamPath)) {
      void prepareBlend();
    }
  });
  onEngineTracksUpdated((entryIds) => {
    const next = player.displayedTrack && trackAfter(player.displayedTrack);
    if (next && entryIds.includes(queueEntryId(next))) void prepareBlend();
  });
}
