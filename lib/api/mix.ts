import { api } from "./client";
import { parseMixAnalysis, type MixAnalysis } from "@/lib/automix/analysis";

/** Stems are paths on the API base, like a stream path; ?token= authenticates them. */
export type MixStems = {
  codec: "aac" | "flac";
  vocalsUrl: string;
  drumsUrl: string;
};

export type MixInfo = {
  mediaFileId: number;
  analysis: MixAnalysis;
  stems: MixStems | null;
};

type MixInfoResponse =
  | {
      status: "ready";
      mediaFileId: number;
      analysis: unknown;
      stems: MixStems | null;
    }
  | { status: "pending"; mediaFileId: number };

/**
 * What Aurral knows about a track for Blend. Null while the server has not
 * analyzed the track, or when its analysis is not one this app can read.
 */
export async function getMixInfo(
  albumId: string,
  trackId: string,
): Promise<MixInfo | null> {
  const response = await api.get<MixInfoResponse>(
    `/mix/tracks/${encodeURIComponent(albumId)}/${encodeURIComponent(trackId)}`,
  );
  if (response.status !== "ready") return null;
  const analysis = parseMixAnalysis(response.analysis);
  if (!analysis) return null;
  return {
    mediaFileId: response.mediaFileId,
    analysis,
    stems: response.stems ?? null,
  };
}
