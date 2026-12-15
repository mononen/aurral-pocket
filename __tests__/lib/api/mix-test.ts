jest.mock("@/lib/api/client", () => ({ api: { get: jest.fn() } }));

import { api } from "@/lib/api/client";
import { getMixInfo } from "@/lib/api/mix";

const get = jest.mocked(api.get);

const analysis = {
  version: 1,
  analyzerVersion: "1.0.0-aac",
  source: {
    path: "/a.flac",
    size: 1,
    mtimeMs: null,
    lossless: true,
    codec: "flac",
  },
  sampleRate: 44100,
  frames: 441000,
  durationSec: 10,
  bpm: 120,
  gridConfidence: 0.9,
  beats: [0, 0.5, 1],
  downbeats: [0],
  key: { camelot: "8A", confidence: 0.5 },
  phrases: [0],
  curves: null,
  mixIn: [],
  mixOut: [],
};
const stems = {
  codec: "aac",
  vocalsUrl: "/mix/stems/5/vocals",
  drumsUrl: "/mix/stems/5/drums",
};

afterEach(() => get.mockReset());

describe("getMixInfo", () => {
  it("returns the analysis and stems of a ready track", async () => {
    get.mockResolvedValue({ status: "ready", mediaFileId: 5, analysis, stems });

    await expect(getMixInfo("a/1", "2")).resolves.toEqual({
      mediaFileId: 5,
      analysis,
      stems,
    });
    expect(get).toHaveBeenCalledWith("/mix/tracks/a%2F1/2");
  });

  it("returns null while the track is pending", async () => {
    get.mockResolvedValue({ status: "pending", mediaFileId: 5 });

    await expect(getMixInfo("1", "2")).resolves.toBeNull();
  });

  it("returns null for an analysis whose beats do not increase", async () => {
    get.mockResolvedValue({
      status: "ready",
      mediaFileId: 5,
      analysis: { ...analysis, beats: [0, 1, 0.5] },
      stems: null,
    });

    await expect(getMixInfo("1", "2")).resolves.toBeNull();
  });
});
