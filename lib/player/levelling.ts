import { Equalizer, TrackPlayer } from "react-native-nitro-player";
import { IS_IOS } from "@/constants/platform";
import { isOffline } from "@/lib/offline/network";
import { savedLoudness } from "@/lib/offline/saved-library";
import {
  askLoudness,
  knownLoudness,
  levelingChoice,
  levelingGain,
  onLoudnessMeasured,
} from "@/lib/player/loudness";
import {
  getPlaybackSettings,
  onPlaybackSettingsChange,
  playbackSettingsReady,
} from "@/lib/player/playback-settings";
import { player, trackAfter } from "@/lib/player/player-state";
import { queueEntryId, type PlayerTrack } from "@/lib/player/track-item";

/*
 * Levelling. The engine has one volume for the player, so it's set again at
 * every track change: full, or lower for a track Aurral measured as loud. A
 * quiet track turned up gets its own boost from the engine, and the next
 * track's is sent ahead, so a gapless move starts it at its level.
 *
 * With Blend on, an iPhone's engine turns loud tracks down the same way, and
 * the volume stays full: one set as the next track is reported would land
 * in the middle of what a Blend plays on through.
 */

/** The engine's volume as last set, from 0 to 100. Null until it's set. */
let engineVolume: number | null = null;
/** The track shown's level, from levelFor when it was last chosen. */
let shownLevel = 1;
/**
 * Whether the engine turns the track shown down, not the volume. Chosen as it
 * starts: the engine's change comes a moment after the volume's.
 */
let engineTurnsDown = false;
/** The boosts last sent, to skip sending the same again. */
let sentBoosts: string | null = null;
/**
 * Once the current track has played, a measurement waits for it to start again
 * rather than turn it down mid-song, as on the web.
 */
let currentTrackHeard = false;

export function levelFromTheTop(): void {
  currentTrackHeard = false;
  engineTurnsDown = IS_IOS && getPlaybackSettings().blend;
  applyVolume();
}

/** Undefined while Aurral hasn't said; null when there's nothing to level. */
function loudnessOf(item: PlayerTrack): number | null | undefined {
  if (!item.streamPath || item.isPreview) return null;
  return savedLoudness(item.id) ?? knownLoudness(item.streamPath);
}

/** The share of full volume that levels the track. Over 1 turns it up. */
export function levelFor(item: PlayerTrack | null): number {
  const leveling = levelingChoice(getPlaybackSettings());
  const lufs = item && leveling ? loudnessOf(item) : null;
  return typeof lufs === "number" && leveling
    ? levelingGain(lufs, leveling)
    : 1;
}

function applyVolume(): void {
  // A Cast device plays on while iOS suspends the app, when nothing could
  // level its next track, so it plays every track at full.
  if (player.casting) return;
  shownLevel = levelFor(player.displayedTrack);
  sendBoosts();
  const volume = engineTurnsDown ? 100 : Math.min(1, shownLevel) * 100;
  if (volume === engineVolume) return;
  engineVolume = volume;
  TrackPlayer.setVolume(volume).catch(() => {
    if (engineVolume === volume) engineVolume = null;
  });
}

function sendBoosts(): void {
  const current = player.displayedTrack;
  const next = current && trackAfter(current);
  const boosts: Record<string, number> = {};
  const shownBoost = engineTurnsDown ? shownLevel : Math.max(1, shownLevel);
  if (current && shownBoost !== 1) boosts[queueEntryId(current)] = shownBoost;
  const nextId = next && queueEntryId(next);
  const nextLevel = levelFor(next);
  const nextBoost =
    IS_IOS && getPlaybackSettings().blend ? nextLevel : Math.max(1, nextLevel);
  // A track that repeats alone keeps the boost chosen as it started.
  if (
    current &&
    nextId &&
    nextId !== queueEntryId(current) &&
    nextBoost !== 1
  ) {
    boosts[nextId] = nextBoost;
  }
  const sending = JSON.stringify(boosts);
  if (sending === sentBoosts) return;
  sentBoosts = sending;
  TrackPlayer.setTrackBoosts(boosts).catch(() => {
    if (sentBoosts === sending) sentBoosts = null;
  });
}

/** The level the track shown plays at. */
export function shownTrackLevel(): number {
  return shownLevel;
}

/** Whether the volume is full, so it can stay put as the next track starts. */
export function playsAtFullVolume(): boolean {
  return engineTurnsDown || shownLevel >= 1;
}

/** Equalizer.isEnabled answers the old state until a change lands. */
let sentEqualizerOn: boolean | null = null;

/**
 * On iOS the engine turns a track up in its audio tap, which it puts on queued
 * items only while its equalizer is on. Pocket keeps the equalizer flat.
 */
function followTurnUpSwitch(): void {
  if (!IS_IOS) return;
  const on = getPlaybackSettings().turnUpQuietTracks;
  if (on === (sentEqualizerOn ?? Equalizer.isEnabled())) return;
  sentEqualizerOn = on;
  Equalizer.setEnabled(on).catch(() => {
    if (sentEqualizerOn === on) sentEqualizerOn = null;
  });
}

/** The current track's and the next one's, so the next starts level. */
export function levelCurrentAndNext(): void {
  const current = player.displayedTrack;
  const wanted =
    current && levelingChoice(getPlaybackSettings()) && !isOffline()
      ? [current, trackAfter(current)]
      : [];
  askLoudness(
    wanted.flatMap((item) =>
      item?.streamPath && loudnessOf(item) === undefined
        ? [item.streamPath]
        : [],
    ),
  );
  sendBoosts();
}

/** The current track has played, so a measurement now waits for it to start again. */
export function markCurrentTrackHeard(): void {
  currentTrackHeard = true;
}

/** Set the volume again, as the engine may no longer have the one last set. */
export function resendVolume(): void {
  engineVolume = null;
  applyVolume();
}

/** Follow the levelling switches and Aurral's measurements. Called once. */
export function wireLevelling(): void {
  let leveling = getPlaybackSettings();
  onPlaybackSettingsChange((next) => {
    if (
      next.levelLoudTracks !== leveling.levelLoudTracks ||
      next.turnUpQuietTracks !== leveling.turnUpQuietTracks
    ) {
      leveling = next;
      followTurnUpSwitch();
      applyVolume();
      levelCurrentAndNext();
    } else if (next.blend !== leveling.blend) {
      leveling = next;
      sendBoosts();
    }
  });
  onLoudnessMeasured((streamPath) => {
    if (
      !currentTrackHeard &&
      player.displayedTrack?.streamPath === streamPath
    ) {
      applyVolume();
    } else {
      sendBoosts();
    }
  });
  void playbackSettingsReady().then(followTurnUpSwitch);
}
