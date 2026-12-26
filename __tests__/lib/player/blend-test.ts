import type { MixAnalysis } from "@/lib/automix/analysis";
import type { MixInfo } from "@/lib/api/mix";
import type { PlayerTrack } from "@/lib/player/track-item";
import type * as FakeFileSystem from "@/test-support/expo-file-system";

let mockIOS = true;
jest.mock("@/constants/platform", () => ({
  get IS_IOS() {
    return mockIOS;
  },
  get IS_ANDROID() {
    return !mockIOS;
  },
}));
jest.mock("@/lib/api/mix", () => ({ getMixInfo: jest.fn() }));
jest.mock("@/lib/player/player-log", () => ({ notePlayer: jest.fn() }));
jest.mock("@/lib/server-health", () => ({
  serverListsFeature: jest.fn(() => true),
}));
jest.mock("@/lib/player/levelling", () => ({
  levelFor: jest.fn(() => 1),
  shownTrackLevel: jest.fn(() => 1),
  playsAtFullVolume: jest.fn(() => true),
}));
jest.mock("@/lib/player/loudness", () => ({
  onLoudnessMeasured: jest.fn(() => () => {}),
}));
jest.mock("@/lib/player/track-sources", () => ({
  localFilePath: jest.fn(),
  transcodeFor: jest.fn(),
  onEngineTracksUpdated: jest.fn(() => () => {}),
}));
jest.mock("@/lib/offline/audio-cache", () => ({
  onCachedFilesChange: jest.fn(() => () => {}),
  streamHasRoom: jest.fn(async () => {}),
}));
jest.mock("@/lib/offline/network", () => ({
  isOffline: () => false,
  isMetered: jest.fn(() => false),
  networkKnown: async () => {},
  onNetworkChange: () => () => {},
  onMeteredChange: () => () => {},
}));

// The blend module, the settings and the fake disk keep module state, so each
// test loads fresh copies.
let blend: typeof import("@/lib/player/blend");
let state: typeof import("@/lib/player/player-state");
let settings: typeof import("@/lib/player/playback-settings");
let planner: typeof import("@/lib/automix/planner");
let fs: typeof FakeFileSystem;
let engine: jest.Mocked<typeof import("react-native-nitro-player").TrackPlayer>;
let getMixInfo: jest.Mock;
let localFilePath: jest.Mock;
let transcodeFor: jest.Mock;
let serverListsFeature: jest.Mock;
let onCachedFilesChange: jest.Mock;
let onEngineTracksUpdated: jest.Mock;
let streamHasRoom: jest.Mock;
let isMetered: jest.Mock;
let sleepTimer: typeof import("@/lib/player/sleep-timer");
let levelling: jest.Mocked<typeof import("@/lib/player/levelling")>;
let onLoudnessMeasured: jest.Mock;
let notePlayer: jest.Mock;
let setActiveScope: typeof import("@/lib/account-scope").setActiveScope;

function analysis(bpm: number, beatCount: number): MixAnalysis {
  const period = 60 / bpm;
  const beats = Array.from({ length: beatCount }, (_, i) => i * period);
  return {
    version: 1,
    analyzerVersion: "1.0.0-aac",
    source: {
      path: "/a.flac",
      size: 1,
      mtimeMs: 1,
      lossless: true,
      codec: "flac",
    },
    sampleRate: 44100,
    frames: Math.round(beats.at(-1)! * 44100),
    durationSec: beats.at(-1)!,
    bpm,
    gridConfidence: 0.95,
    beats,
    downbeats: beats.map((_, i) => i).filter((i) => i % 4 === 0),
    key: null,
    phrases: [],
    curves: null,
    mixIn: [{ timeSec: 0, beat: 0, score: 1 }],
    mixOut: [{ timeSec: beats[200], beat: 200, score: 1 }],
  };
}

function info(
  mediaFileId: number,
  bpm: number,
  stems: MixInfo["stems"] = {
    codec: "aac",
    vocalsUrl: `/mix/stems/${mediaFileId}/vocals`,
    drumsUrl: `/mix/stems/${mediaFileId}/drums`,
  },
): MixInfo {
  return { mediaFileId, analysis: analysis(bpm, 400), stems };
}

function track(id: string): PlayerTrack {
  return {
    id,
    title: id,
    artist: "Artist",
    album: "Album",
    duration: 200,
    url: `https://music.example/library/stream/1/${id}`,
    artwork: null,
    streamPath: `/library/stream/1/${id}`,
    coverPath: null,
    trackMbid: null,
    artistMbid: null,
    albumMbid: null,
    favorite: null,
  };
}

const A = track("10");
const B = track("11");

function start() {
  mockIOS = true;
  jest.resetModules();
  fs = require("@/test-support/expo-file-system");
  fs.resetFileSystem();
  engine = require("react-native-nitro-player").TrackPlayer;
  getMixInfo = require("@/lib/api/mix").getMixInfo;
  localFilePath = require("@/lib/player/track-sources").localFilePath;
  transcodeFor = require("@/lib/player/track-sources").transcodeFor;
  serverListsFeature = require("@/lib/server-health").serverListsFeature;
  onCachedFilesChange =
    require("@/lib/offline/audio-cache").onCachedFilesChange;
  streamHasRoom = require("@/lib/offline/audio-cache").streamHasRoom;
  onEngineTracksUpdated =
    require("@/lib/player/track-sources").onEngineTracksUpdated;
  isMetered = require("@/lib/offline/network").isMetered;
  sleepTimer = require("@/lib/player/sleep-timer");
  levelling = require("@/lib/player/levelling");
  onLoudnessMeasured = require("@/lib/player/loudness").onLoudnessMeasured;
  notePlayer = require("@/lib/player/player-log").notePlayer;
  setActiveScope = require("@/lib/account-scope").setActiveScope;
  const client = require("@/lib/api/client");
  client.setBaseUrl("https://music.example");
  client.setAuthToken("token-1");
  settings = require("@/lib/player/playback-settings");
  state = require("@/lib/player/player-state");
  planner = require("@/lib/automix/planner");
  blend = require("@/lib/player/blend");

  state.player.displayedTrack = A;
  state.player.queueOrder = [A, B];
  state.player.repeatMode = "off";
  state.player.casting = false;
  state.player.playbackState = "playing";
  state.player.progressSnapshot = { position: 5, duration: 200 };
  getMixInfo.mockImplementation(async (_album: string, id: string) =>
    id === "10" ? info(7, 120) : info(8, 124),
  );
  localFilePath.mockImplementation((item: PlayerTrack) =>
    item.id === "11" ? "/caches/prefetch/11.flac" : null,
  );
  transcodeFor.mockReturnValue(undefined);
  settings.setPlaybackSettings({ blend: true });
}

async function until(done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Finishes the four stem downloads a Blend with stems starts. */
async function finishStemDownloads(after = 0) {
  for (let i = after; i < after + 4; i++) {
    await until(() => fs.downloads.length > i);
    fs.downloads[i].finish(1_000);
  }
}

/** The engine holds a Blend of A into B, and its calls so far are forgotten. */
async function armed() {
  engine.armBlend.mockResolvedValue(true);
  const prepared = blend.prepareBlend();
  await finishStemDownloads();
  await prepared;
  const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
  engine.armBlend.mockClear();
  engine.cancelBlend.mockClear();
  return sent;
}

beforeEach(start);

describe("preparing a Blend", () => {
  it("arms the engine with the planner's recipe and the stems fetched for both tracks", async () => {
    const prepared = blend.prepareBlend();
    await finishStemDownloads();
    await prepared;

    expect(engine.armBlend).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
    const expected = planner.planTransition({
      outgoing: {
        analysis: analysis(120, 400),
        durationSec: 200,
        hasStems: true,
      },
      incoming: {
        analysis: analysis(124, 400),
        durationSec: 200,
        hasStems: true,
      },
      nowSec: 5,
    });
    expect(expected.kind).toBe("blend");
    expect(expected.usesStems).toBe(true);
    expect(sent).toEqual({
      outgoingId: "10",
      incomingId: "11",
      recipe: JSON.parse(JSON.stringify(expected)),
      incomingLevelScale: 1,
      files: {
        incoming: "/caches/prefetch/11.flac",
        outgoingVocals: "/caches/blend/1_7_1.0.0-aac_1/vocals.m4a",
        outgoingDrums: "/caches/blend/1_7_1.0.0-aac_1/drums.m4a",
        incomingVocals: "/caches/blend/1_8_1.0.0-aac_1/vocals.m4a",
        incomingDrums: "/caches/blend/1_8_1.0.0-aac_1/drums.m4a",
      },
    });
    expect(fs.downloads.map((download) => download.url).sort()).toEqual([
      "https://music.example/api/mix/stems/7/drums?token=token-1",
      "https://music.example/api/mix/stems/7/vocals?token=token-1",
      "https://music.example/api/mix/stems/8/drums?token=token-1",
      "https://music.example/api/mix/stems/8/vocals?token=token-1",
    ]);
  });

  it.each([
    ["just ahead of its overlap, which the engine may play already", -2.5],
    ["inside its overlap", 3],
  ])("leaves an armed plan alone %s", async (_where, offset) => {
    const { recipe } = await armed();

    state.player.progressSnapshot = {
      position: recipe.outgoingStartSec + offset,
      duration: 200,
    };
    await blend.prepareBlend();

    expect(engine.cancelBlend).not.toHaveBeenCalled();
    expect(engine.armBlend).not.toHaveBeenCalled();
  });

  it("cancels the plan the engine holds before it arms another", async () => {
    await armed();

    await blend.prepareBlend();

    expect(engine.cancelBlend).toHaveBeenCalledTimes(1);
    expect(engine.armBlend).toHaveBeenCalledTimes(1);
    expect(engine.cancelBlend.mock.invocationCallOrder[0]).toBeLessThan(
      engine.armBlend.mock.invocationCallOrder[0],
    );
  });

  it("fetches a song's stems again for another server", async () => {
    await armed();

    setActiveScope({ accountId: "2", serverId: "2" });
    const elsewhere = blend.prepareBlend();
    await finishStemDownloads(4);
    await elsewhere;
    expect(fs.downloads).toHaveLength(8);
    expect(new Set(fs.downloads.map((task) => task.destination)).size).toBe(8);
  });

  it.each([
    [
      "its file was replaced",
      (again: MixAnalysis) => (again.source.mtimeMs = 2),
    ],
    [
      "a newer analyzer split it",
      (again: MixAnalysis) => (again.analyzerVersion = "1.1.0-aac"),
    ],
  ])("fetches a song's stems again once %s", async (_why, change) => {
    await armed();
    const client = require("@/lib/api/client");
    // The app keeps an analysis until it starts again, or finds the server
    // at another address.
    client.setBaseUrl("https://home.example");
    getMixInfo.mockImplementation(async (_album: string, id: string) => {
      if (id === "11") return info(8, 124);
      const again = info(7, 120);
      change(again.analysis);
      return again;
    });
    const prepared = blend.prepareBlend();
    await until(() => fs.downloads.length > 4);
    fs.downloads[4].finish(1_000);
    await until(() => fs.downloads.length > 5);
    fs.downloads[5].finish(1_000);
    await prepared;

    expect(fs.downloads.slice(4).map((task) => task.url)).toEqual([
      expect.stringContaining("/mix/stems/7/vocals"),
      expect.stringContaining("/mix/stems/7/drums"),
    ]);
  });

  it("levels the next track against the level this one started at", async () => {
    levelling.shownTrackLevel.mockReturnValue(0.8);
    levelling.levelFor.mockImplementation((item) =>
      item?.id === "11" ? 0.4 : 0.5,
    );
    transcodeFor.mockReturnValue({ format: "aac", kbps: 128 });
    await blend.prepareBlend();

    const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
    expect(sent.incomingLevelScale).toBeCloseTo(0.5);
  });

  it("releases its downloads, and logs one that failed", async () => {
    const release = jest.spyOn(fs.DownloadTask.prototype, "release");
    const prepared = blend.prepareBlend();
    await until(() => fs.downloads.length > 0);
    fs.downloads[0].finish(1_000);
    await until(() => fs.downloads.length > 1);
    fs.downloads[1].fail("HTTP 500");
    await prepared;

    expect(release).toHaveBeenCalledTimes(2);
    expect(notePlayer).toHaveBeenCalledWith(
      expect.stringContaining("HTTP 500"),
    );
  });

  it("plans without stems for a track that streams a converted copy", async () => {
    transcodeFor.mockImplementation((item: PlayerTrack) =>
      item.id === "10" ? { format: "aac", kbps: 128 } : undefined,
    );
    await blend.prepareBlend();

    expect(fs.downloads).toHaveLength(0);
    const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
    expect(sent.recipe.usesStems).toBe(false);
    expect(sent.files).toEqual({ incoming: "/caches/prefetch/11.flac" });
  });

  it("plans without stems when a stem cannot be fetched", async () => {
    const prepared = blend.prepareBlend();
    await until(() => fs.downloads.length > 0);
    fs.downloads[0].fail("offline");
    await prepared;

    expect(engine.armBlend).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
    expect(sent.recipe.usesStems).toBe(false);
    expect(Object.keys(sent.files)).toEqual(["incoming"]);
  });

  it("holds the stems back until the playing song's stream has room", async () => {
    let makeRoom = () => {};
    streamHasRoom.mockReturnValueOnce(
      new Promise<void>((resolve) => (makeRoom = resolve)),
    );
    const prepared = blend.prepareBlend();
    await until(() => streamHasRoom.mock.calls.length > 0);
    expect(fs.downloads).toHaveLength(0);

    makeRoom();
    await finishStemDownloads();
    await prepared;
    expect(engine.armBlend).toHaveBeenCalledTimes(1);
  });

  it("fetches no stems on cellular with Wi-Fi Only on", async () => {
    isMetered.mockReturnValue(true);
    settings.setPlaybackSettings({ wifiOnly: true });
    await blend.prepareBlend();

    expect(fs.downloads).toHaveLength(0);
    const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
    expect(sent.recipe.usesStems).toBe(false);
  });

  it("picks up a stem download a call that was passed over started", async () => {
    const first = blend.prepareBlend();
    await until(() => fs.downloads.length > 0);
    const second = blend.prepareBlend();
    await finishStemDownloads();
    await Promise.all([first, second]);

    expect(fs.downloads).toHaveLength(4);
    expect(engine.armBlend).toHaveBeenCalledTimes(1);
  });

  it("plans from where the song has got to once the stems are here", async () => {
    const prepared = blend.prepareBlend();
    await until(() => fs.downloads.length > 0);
    // Past the mix-out point the first plan chose, at 100 seconds.
    state.player.progressSnapshot = { position: 120, duration: 200 };
    await finishStemDownloads();
    await prepared;

    const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
    expect(sent.recipe.kind).toBe("crossfade");
    expect(sent.recipe.outgoingStartSec).toBeGreaterThan(120);
  });

  it("waits for the next track's file, then arms", async () => {
    localFilePath.mockReturnValue(null);
    transcodeFor.mockReturnValue({ format: "aac", kbps: 128 });
    const prepared = blend.prepareBlend();
    await until(() => onCachedFilesChange.mock.calls.length > 0);
    expect(engine.armBlend).not.toHaveBeenCalled();

    localFilePath.mockImplementation((item: PlayerTrack) =>
      item.id === "11" ? "/caches/prefetch/11.m4a" : null,
    );
    onCachedFilesChange.mock.calls[0][0](["11"]);
    await prepared;

    expect(engine.armBlend).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a file when a newer call takes over", async () => {
    localFilePath.mockReturnValue(null);
    const stop = jest.fn();
    onCachedFilesChange.mockReturnValue(stop);
    const first = blend.prepareBlend();
    await until(() => onCachedFilesChange.mock.calls.length > 0);
    state.player.casting = true;
    await blend.prepareBlend();
    await first;

    expect(stop).toHaveBeenCalledTimes(1);
    expect(engine.armBlend).not.toHaveBeenCalled();
  });

  it("does not ask again for an analysis already known, and asks again for one that was pending after ten minutes", async () => {
    getMixInfo.mockImplementation(async (_album: string, id: string) =>
      id === "10" ? info(7, 120) : null,
    );
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(1_000_000);
    await blend.prepareBlend();
    expect(getMixInfo).toHaveBeenCalledTimes(2);

    now.mockReturnValue(1_000_000 + 9 * 60_000);
    await blend.prepareBlend();
    expect(getMixInfo).toHaveBeenCalledTimes(2);

    now.mockReturnValue(1_000_000 + 11 * 60_000);
    await blend.prepareBlend();
    expect(getMixInfo).toHaveBeenCalledTimes(3);
    expect(getMixInfo).toHaveBeenLastCalledWith("1", "11");
    now.mockRestore();
    expect(engine.armBlend).not.toHaveBeenCalled();
  });

  it("keeps the newest stems when the folder outgrows its limit", async () => {
    fs.writeFakeFile("file:///caches/blend/1/vocals.m4a", 300_000_000, 1);
    fs.writeFakeFile("file:///caches/blend/2/vocals.m4a", 300_000_000, 2);
    const prepared = blend.prepareBlend();
    await finishStemDownloads();
    await prepared;

    expect(fs.fakeFileExists("file:///caches/blend/1/vocals.m4a")).toBe(false);
    expect(fs.fakeFileExists("file:///caches/blend/2/vocals.m4a")).toBe(true);
    expect(
      fs.fakeFileExists("file:///caches/blend/1_7_1.0.0-aac_1/vocals.m4a"),
    ).toBe(true);
  });
});

describe("leaving Blend disarmed", () => {
  it.each([
    ["casting", () => (state.player.casting = true)],
    ["paused", () => (state.player.playbackState = "paused")],
    ["the player sleeps at the song's end", () => sleepTimer.sleepAtSongEnd()],
    [
      "the player sleeps at the end of an album that ends here",
      () => {
        state.player.queueAlbumContext = {
          albumTitle: "Album",
          artistName: "Artist",
          coverPath: null,
          artworkUrl: null,
          albumMbid: null,
          artistMbid: null,
          albumRef: "1",
        } as typeof state.player.queueAlbumContext;
        state.player.queueOrder = [track("9"), A, { ...B, autoplay: true }];
        sleepTimer.sleepAtSourceEnd();
      },
    ],
    ["repeat is one", () => (state.player.repeatMode = "one")],
    [
      "the volume has to change with the track",
      () => levelling.playsAtFullVolume.mockReturnValue(false),
    ],
    [
      "this track is longer than Aurral analyzes",
      () => (state.player.displayedTrack = { ...A, duration: 901 }),
    ],
    [
      "the next track is longer than Aurral analyzes",
      () => (state.player.queueOrder = [A, { ...B, duration: 901 }]),
    ],
    ["the server lacks it", () => serverListsFeature.mockReturnValue(false)],
    ["nothing follows", () => (state.player.queueOrder = [A])],
    [
      "the next track is a preview",
      () => (state.player.queueOrder = [A, { ...B, isPreview: true }]),
    ],
  ])("when %s", async (_case, setUp) => {
    await armed();
    getMixInfo.mockClear();
    setUp();
    await blend.prepareBlend();

    expect(engine.cancelBlend).toHaveBeenCalledTimes(1);
    expect(getMixInfo).not.toHaveBeenCalled();
    expect(engine.armBlend).not.toHaveBeenCalled();
  });

  it.each([
    ["with Blend off", () => settings.setPlaybackSettings({ blend: false })],
    ["on Android", () => (mockIOS = false)],
  ])("%s, never calls the engine", async (_case, setUp) => {
    setUp();
    blend.wireBlend();
    await settings.playbackSettingsReady();
    await blend.prepareBlend();
    await blend.replanBlend();

    expect(engine.setBlendEnabled).not.toHaveBeenCalled();
    expect(engine.cancelBlend).not.toHaveBeenCalled();
    expect(engine.armBlend).not.toHaveBeenCalled();
  });

  it("when either track is not analyzed yet", async () => {
    getMixInfo.mockImplementation(async (_album: string, id: string) =>
      id === "10" ? info(7, 120) : null,
    );
    await blend.prepareBlend();

    expect(engine.armBlend).not.toHaveBeenCalled();
  });

  it("when the planner picks a gapless end", async () => {
    getMixInfo.mockImplementation(async (_album: string, id: string) =>
      id === "10" ? { ...info(7, 120), analysis: null } : info(8, 124),
    );
    await blend.prepareBlend();

    expect(engine.armBlend).not.toHaveBeenCalled();
  });
});

describe("following the switch", () => {
  it("tells the engine as Blend goes on and off, which drops the stems too", async () => {
    settings.setPlaybackSettings({ blend: false });
    blend.wireBlend();
    await settings.playbackSettingsReady();

    settings.setPlaybackSettings({ blend: true });
    expect(engine.setBlendEnabled).toHaveBeenLastCalledWith(true);
    await finishStemDownloads();
    await until(() => engine.armBlend.mock.calls.length > 0);
    expect(new fs.Directory(fs.Paths.cache, "blend").exists).toBe(true);

    settings.setPlaybackSettings({ blend: false });
    expect(engine.setBlendEnabled).toHaveBeenLastCalledWith(false);
    expect(new fs.Directory(fs.Paths.cache, "blend").exists).toBe(false);
  });

  it("prepares again once either track is measured, as its level changes", async () => {
    blend.wireBlend();
    await settings.playbackSettingsReady();
    await finishStemDownloads();
    await until(() => engine.armBlend.mock.calls.length > 0);
    engine.armBlend.mockClear();
    const [measured] = onLoudnessMeasured.mock.calls[0];

    measured("/library/stream/1/12", -9);
    await until(() => false);
    expect(engine.armBlend).not.toHaveBeenCalled();

    measured(B.streamPath, -9);
    await until(() => engine.armBlend.mock.calls.length > 0);
    expect(engine.armBlend).toHaveBeenCalledTimes(1);
  });

  it("leaves the overlap alone as the next track's details change", async () => {
    engine.armBlend.mockResolvedValue(true);
    blend.wireBlend();
    await settings.playbackSettingsReady();
    await finishStemDownloads();
    await until(() => engine.armBlend.mock.calls.length > 0);
    await until(() => false);
    const { recipe } = JSON.parse(engine.armBlend.mock.calls[0][0]);
    engine.cancelBlend.mockClear();
    state.player.progressSnapshot = {
      position: recipe.outgoingStartSec + 3,
      duration: 200,
    };

    onEngineTracksUpdated.mock.calls[0][0](["11"]);
    await until(() => false);
    expect(engine.cancelBlend).not.toHaveBeenCalled();
  });

  it("prepares again as a sleep timer that holds it off is turned off", async () => {
    blend.wireBlend();
    await settings.playbackSettingsReady();
    await finishStemDownloads();
    await until(() => engine.armBlend.mock.calls.length > 0);
    engine.armBlend.mockClear();

    sleepTimer.sleepAtSongEnd();
    await until(() => false);
    expect(engine.armBlend).not.toHaveBeenCalled();

    sleepTimer.turnOffSleepTimer();
    await until(() => engine.armBlend.mock.calls.length > 0);
    expect(engine.armBlend).toHaveBeenCalledTimes(1);
  });

  it("prepares again once the engine loads the next track anew", async () => {
    blend.wireBlend();
    await settings.playbackSettingsReady();
    await finishStemDownloads();
    await until(() => engine.armBlend.mock.calls.length > 0);
    engine.armBlend.mockClear();
    const [updated] = onEngineTracksUpdated.mock.calls[0];

    updated(["10", "12"]);
    await until(() => false);
    expect(engine.armBlend).not.toHaveBeenCalled();

    updated(["11"]);
    await until(() => engine.armBlend.mock.calls.length > 0);
    expect(engine.armBlend).toHaveBeenCalledTimes(1);
  });

  it("leaves the overlap for a new plan after a seek", async () => {
    engine.armBlend.mockResolvedValue(true);
    const first = blend.prepareBlend();
    await finishStemDownloads();
    await first;
    engine.armBlend.mockClear();

    state.player.progressSnapshot = { position: 110, duration: 200 };
    await blend.replanBlend();

    const sent = JSON.parse(engine.armBlend.mock.calls[0][0]);
    expect(sent.recipe.outgoingStartSec).toBeGreaterThan(110);
  });
});
