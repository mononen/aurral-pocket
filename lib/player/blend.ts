import { TrackPlayer } from "react-native-nitro-player";
import { Directory, File, Paths } from "expo-file-system";
import { IS_IOS } from "@/constants/platform";
import {
  buildAuthenticatedUrl,
  customHeadersFor,
  getServerUrl,
} from "@/lib/api/client";
import { getMixInfo, type MixInfo } from "@/lib/api/mix";
import {
  planTransition,
  type TrackMix,
  type TransitionRecipe,
} from "@/lib/automix/planner";
import { onCachedFilesChange, streamHasRoom } from "@/lib/offline/audio-cache";
import { downloadHold, enginePath } from "@/lib/offline/download";
import { levelFor } from "@/lib/player/levelling";
import {
  getPlaybackSettings,
  onPlaybackSettingsChange,
  playbackSettingsReady,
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
const STEM_CACHE_BYTES = 500_000_000;

type Cached = { info: MixInfo | null; expires: number };
const mixInfos = new Map<string, Cached>();

/** The plan the engine holds, so a call during its overlap leaves it be. */
let armedPlan: {
  outgoingId: string;
  incomingId: string;
  recipe: TransitionRecipe;
} | null = null;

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

function stemDirectory(mediaFileId: number): Directory {
  return new Directory(Paths.cache, "blend", String(mediaFileId));
}

/** Stem downloads under way, by file, which outlive the call that started them. */
const stemDownloads = new Map<string, Promise<void>>();

/**
 * Fetches a stem unless the phone has it, once the playing song's stream can
 * spare the connection. Resolves with its path.
 */
async function fetchStem(
  info: MixInfo,
  stem: "vocals" | "drums",
  signal: AbortSignal,
): Promise<string> {
  const { codec, vocalsUrl, drumsUrl } = info.stems!;
  const directory = stemDirectory(info.mediaFileId);
  const file = new File(
    directory,
    `${stem}.${codec === "aac" ? "m4a" : "flac"}`,
  );
  if (file.exists) return enginePath(file);
  if (downloadHold() !== null) throw new Error("Downloads are on hold");
  await streamHasRoom(signal);
  if (signal.aborted) throw new Error("Passed over");
  let download = stemDownloads.get(file.uri);
  if (!download) {
    download = downloadStem(
      directory,
      file,
      stem === "vocals" ? vocalsUrl : drumsUrl,
    ).finally(() => stemDownloads.delete(file.uri));
    stemDownloads.set(file.uri, download);
  }
  await download;
  return enginePath(file);
}

async function downloadStem(
  directory: Directory,
  file: File,
  path: string,
): Promise<void> {
  const url = buildAuthenticatedUrl(path);
  if (!url) throw new Error("No session");
  directory.create({ intermediates: true, idempotent: true });
  // A download that stops half way must not look like a stem later.
  const partial = new File(directory, `${file.name}.part`);
  try {
    if (partial.exists) partial.delete();
    const downloaded = await File.createDownloadTask(url, partial, {
      headers: customHeadersFor(url),
      sessionType: "foreground",
    }).downloadAsync();
    if (!downloaded) throw new Error("Stem download stopped");
    await downloaded.move(file);
  } catch (error) {
    if (partial.exists) partial.delete();
    throw error;
  }
}

/** Deletes the oldest stems until the folder fits, never one in `keep`. */
function trimStemCache(keep: Set<string>): void {
  const root = new Directory(Paths.cache, "blend");
  if (!root.exists) return;
  const files: { file: File; bytes: number; modified: number }[] = [];
  const folders: Directory[] = [];
  for (const folder of root.list()) {
    if (!(folder instanceof Directory)) continue;
    folders.push(folder);
    for (const file of folder.list()) {
      if (!(file instanceof File)) continue;
      files.push({
        file,
        bytes: file.size ?? 0,
        modified: file.info().modificationTime ?? 0,
      });
    }
  }
  let total = files.reduce((sum, { bytes }) => sum + bytes, 0);
  files.sort((a, b) => a.modified - b.modified);
  for (const { file, bytes } of files) {
    if (total <= STEM_CACHE_BYTES) break;
    if (keep.has(enginePath(file))) continue;
    file.delete();
    total -= bytes;
  }
  for (const folder of folders) {
    if (folder.list().length === 0) folder.delete();
  }
}

/**
 * Arms the engine to mix the playing track into the next one, or leaves it
 * disarmed. Called whenever what plays or what follows may have changed.
 */
export async function prepareBlend(): Promise<void> {
  current?.abort();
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
    currentPosition() >= held.recipe.outgoingStartSec - 1
  ) {
    armedPlan = held;
    return;
  }
  await TrackPlayer.cancelBlend().catch(() => {});
  if (
    !getPlaybackSettings().blend ||
    !IS_IOS ||
    player.playbackState !== "playing" ||
    player.casting ||
    player.repeatMode === "one" ||
    !serverListsFeature("automix") ||
    !outgoing ||
    !incoming ||
    outgoing.isPreview ||
    incoming.isPreview ||
    sleepsAtEndOf(queueEntryId(outgoing)) ||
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
          stems[layer] = await fetchStem(info, stem, signal);
        }
        Object.assign(files, stems);
        trimStemCache(new Set(Object.values(files)));
      } catch {
        // The whole tracks blend without their stems.
      }
      if (stale()) return;
      // The song played on during the downloads.
      recipe = plan(files.outgoingVocals !== undefined);
      if (recipe.kind === "gapless") return;
    }

    const armed = await TrackPlayer.armBlend(
      JSON.stringify({
        outgoingId,
        incomingId,
        recipe,
        incomingLevelScale: levelFor(incoming) / levelFor(outgoing),
        files,
      }),
    );
    if (!armed) notePlayer("blend not armed");
    // The call that replaced this one has cancelled, but its cancel may have
    // run before this arm landed.
    else if (stale()) await TrackPlayer.cancelBlend().catch(() => {});
    else armedPlan = { outgoingId, incomingId, recipe };
  } catch (error) {
    notePlayer(
      `blend failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Prepares a Blend anew after a change the engine drops the last one at. */
export function replanBlend(): Promise<void> {
  armedPlan = null;
  return prepareBlend();
}

/** Follow what a Blend depends on outside the queue. Called once. */
export function wireBlend(): void {
  let sent: boolean | null = null;
  const send = (blend: boolean) => {
    const on = blend && IS_IOS;
    if (on === sent) return;
    sent = on;
    TrackPlayer.setBlendEnabled(on).catch(() => {
      if (sent === on) sent = null;
    });
  };
  let blend = getPlaybackSettings().blend;
  onPlaybackSettingsChange((next) => {
    if (next.blend === blend) return;
    blend = next.blend;
    send(blend);
    void prepareBlend();
  });
  onSleepTimerChange(() => void prepareBlend());
  onEngineTracksUpdated((entryIds) => {
    const next = player.displayedTrack && trackAfter(player.displayedTrack);
    if (next && entryIds.includes(queueEntryId(next))) void replanBlend();
  });
  void playbackSettingsReady().then(() => {
    blend = getPlaybackSettings().blend;
    send(blend);
    void prepareBlend();
  });
}
