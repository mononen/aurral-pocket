import { Directory, File, Paths } from "expo-file-system";
import { activeServerId } from "@/lib/account-scope";
import { buildAuthenticatedUrl, customHeadersFor } from "@/lib/api/client";
import type { MixInfo } from "@/lib/api/mix";
import { enginePath } from "@/lib/offline/download";

/**
 * The vocals and drums Aurral split from songs, fetched for Blend. Each song
 * has its own folder, which names the server, the analyzer and the file they
 * were split from, so another server's song or a replaced file gets its own.
 */

const STEM_CACHE_BYTES = 500_000_000;

export type Stem = "vocals" | "drums";

/** By file. They outlive the caller that started them. */
const downloading = new Map<
  string,
  { done: Promise<void>; cancel: () => void }
>();

function cacheDirectory(): Directory {
  return new Directory(Paths.cache, "blend");
}

function stemFile(info: MixInfo, stem: Stem): File {
  const { analyzerVersion, source } = info.analysis;
  return new File(
    cacheDirectory(),
    [activeServerId(), info.mediaFileId, analyzerVersion, source.mtimeMs].join(
      "_",
    ),
    `${stem}.${info.stems?.codec === "aac" ? "m4a" : "flac"}`,
  );
}

/** The engine's path to a stem on the phone, or null. */
export function cachedStem(info: MixInfo, stem: Stem): string | null {
  const file = stemFile(info, stem);
  return file.exists ? enginePath(file) : null;
}

/** Fetches a stem, or joins its download under way. Resolves with its path. */
export async function fetchStem(info: MixInfo, stem: Stem): Promise<string> {
  const file = stemFile(info, stem);
  let download = downloading.get(file.uri);
  if (!download) {
    const { vocalsUrl, drumsUrl } = info.stems!;
    const url = buildAuthenticatedUrl(stem === "vocals" ? vocalsUrl : drumsUrl);
    if (!url) throw new Error("No session");
    download = startDownload(url, file);
    downloading.set(file.uri, download);
  }
  await download.done;
  return enginePath(file);
}

function startDownload(url: string, file: File) {
  file.parentDirectory.create({ intermediates: true, idempotent: true });
  // A download that stops half way must not look like a stem later.
  const partial = new File(file.parentDirectory, `${file.name}.part`);
  if (partial.exists) partial.delete();
  const task = File.createDownloadTask(url, partial, {
    headers: customHeadersFor(url),
    sessionType: "foreground",
  });
  const run = async () => {
    try {
      const downloaded = await task.downloadAsync();
      if (!downloaded) throw new Error("Stem download stopped");
      await downloaded.move(file);
    } catch (error) {
      if (partial.exists) partial.delete();
      throw error;
    } finally {
      downloading.delete(file.uri);
      task.release();
    }
  };
  return { done: run(), cancel: () => task.cancel() };
}

/** Deletes the oldest stems until they fit, never one whose path is in `keep`. */
export function trimStems(keep: string[]): void {
  const folders = cacheDirectory()
    .list()
    .filter((entry) => entry instanceof Directory);
  const files = folders
    .flatMap((folder) => folder.list())
    .filter((entry) => entry instanceof File)
    .map((file) => ({
      file,
      bytes: file.size,
      modified: file.info().modificationTime ?? 0,
    }))
    .sort((a, b) => a.modified - b.modified);
  let total = files.reduce((sum, { bytes }) => sum + bytes, 0);
  for (const { file, bytes } of files) {
    if (total <= STEM_CACHE_BYTES) break;
    if (keep.includes(enginePath(file))) continue;
    file.delete();
    total -= bytes;
  }
  for (const folder of folders) {
    if (folder.list().length === 0) folder.delete();
  }
}

/** Deletes every stem, and stops the ones on their way. */
export function clearStems(): void {
  for (const { cancel } of downloading.values()) cancel();
  try {
    const directory = cacheDirectory();
    if (directory.exists) directory.delete();
  } catch {}
}
