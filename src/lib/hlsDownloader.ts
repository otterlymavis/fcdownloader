import * as FileSystem from 'expo-file-system/legacy';
import { File, Paths } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import { extractSessionCookies } from './cookieManager';
import { appendDecryptedSegment, remuxTsToMp4 } from './ffmpegMux';
import { debugLog, debugWarn } from './releaseLogger';
import { DetectedMedia, DownloadStatus } from '../types';

export class DRMProtectedError extends Error {
  constructor(msg: string) { super(msg); this.name = 'DRMProtectedError'; }
}

export type ProgressCallback = (done: number, total: number) => void;
export type StatusCallback = (s: DownloadStatus, err?: string) => void;
export interface DownloadOptions {
  signal?: AbortSignal;
  onProgress?: ProgressCallback;
  onStatus?: StatusCallback;
  /** Called when a 403 response suggests a token-expired CDN URL.
   *  Return a fresh URL to retry, or null to fail immediately. */
  onTokenExpired?: (expiredUrl: string) => Promise<string | null>;
}

interface HLSKey { method: string; uri: string; iv?: string; }
/** A downloaded file plus what is needed to decrypt it, if encrypted. */
interface LocalSegment { path: string; keyPath?: string; ivHex?: string; }
interface ParsedPlaylist {
  segments: string[];
  byteRanges?: (string | null)[];
  mediaSequence: number;
  /** Key in effect for each segment; undefined where the segment is clear. */
  keys: (HLSKey | undefined)[];
  initSegmentUrl?: string;
  initKey?: HLSKey;
  isFmp4: boolean;
}

const SEGMENT_BATCH = 12;
const BYTE_RANGE_SEGMENT_BATCH = 3;
const SHARED_BYTE_RANGE_SEGMENT_BATCH = 1;
const SEGMENT_STALL_MS = 30_000; // per-segment wall-clock timeout before retry
const MUX_READ_CHUNK_SIZE = 1024 * 1024;

function getTaskDir(taskId: string): string {
  return `${FileSystem.documentDirectory}downloads/${taskId}/`;
}

function resolveUrl(url: string, base: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  try {
    const b = new URL(base);
    if (url.startsWith('//')) return `${b.protocol}${url}`;
    if (url.startsWith('/')) return `${b.protocol}//${b.host}${url}`;
    return base.slice(0, base.lastIndexOf('/') + 1) + url;
  } catch { return url; }
}

function parseMaster(content: string, baseUrl: string): string | null {
  if (!content.includes('#EXT-X-STREAM-INF')) return null;
  const lines = content.split('\n').map(l => l.trim());
  let bestBw = -1, bestUri: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = parseInt(lines[i].match(/BANDWIDTH=(\d+)/)?.[1] ?? '0', 10);
    const uri = lines[i + 1];
    if (uri && !uri.startsWith('#') && bw >= bestBw) {
      bestBw = bw; bestUri = resolveUrl(uri, baseUrl);
    }
  }
  return bestUri;
}

export function parseMedia(content: string, baseUrl: string): ParsedPlaylist {
  const lines = content.split('\n').map(l => l.trim());
  const segments: string[] = [], keys: (HLSKey | undefined)[] = [], byteRanges: (string | null)[] = [];
  let mediaSequence = 0, isFmp4 = false;
  let key: HLSKey | undefined, initKey: HLSKey | undefined, initSegmentUrl: string | undefined;
  let pendingByteRange: string | null = null;
  let currentOffset = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:'))
      mediaSequence = parseInt(line.split(':')[1], 10);
    else if (line.startsWith('#EXT-X-KEY:')) {
      const method = line.match(/METHOD=([^,\s]+)/)?.[1] ?? '';
      const rawUri = line.match(/URI="([^"]+)"/)?.[1] ?? '';
      const iv = line.match(/IV=([^\s,]+)/)?.[1];
      const kf = line.match(/KEYFORMAT="([^"]+)"/)?.[1];
      if (!method || method === 'NONE') {
        key = undefined;
        continue;
      }
      // Only DRM when KEYFORMAT explicitly names a DRM system.
      // SAMPLE-AES / SAMPLE-AES-CTR without a DRM KEYFORMAT is standard HLS
      // encryption (used by YouTube fMP4 streams); the key URI is public.
      if (kf === 'com.apple.streamingkeydelivery' || kf?.startsWith('urn:uuid:'))
        throw new DRMProtectedError('DRM-protected — stream uses platform DRM (FairPlay/Widevine).');
      key = { method, uri: resolveUrl(rawUri, baseUrl), iv };
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const u = line.match(/URI="([^"]+)"/)?.[1];
      if (u) { initSegmentUrl = resolveUrl(u, baseUrl); initKey = key; isFmp4 = true; }
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.split(':')[1].trim();
    } else if (line && !line.startsWith('#')) {
      const segUrl = resolveUrl(line, baseUrl);
      // Reject lines that resolve to a non-HTTP or whitespace-containing URL
      // (e.g. JS comment lines like "// Source: script.js" that start with "//"
      // would otherwise become "https:// Source: script.js" and crash the download).
      if (!/^https?:\/\/\S/i.test(segUrl)) continue;
      segments.push(segUrl);
      keys.push(key);

      if (pendingByteRange) {
        const parts = pendingByteRange.split('@');
        const length = parseInt(parts[0], 10);
        const offset = parts[1] ? parseInt(parts[1], 10) : currentOffset;
        byteRanges.push(`${length}@${offset}`);
        currentOffset = offset + length;
        pendingByteRange = null;
      } else {
        byteRanges.push(null);
      }

      // Match the file extension only: "video.mp4/seg-1.ts" is MPEG-TS.
      if (/\.(?:m4s|mp4)(?:[?#]|$)/i.test(line)) isFmp4 = true;
    }
  }
  return { segments, byteRanges, mediaSequence, keys, initSegmentUrl, initKey, isFmp4 };
}

function makeHeaders(cookies: string, ua: string, referer: string): Record<string, string> {
  const h: Record<string, string> = { 'User-Agent': ua, 'Accept': '*/*', 'Referer': referer };
  if (cookies) h['Cookie'] = cookies;
  return h;
}

async function fetchText(
  url: string, headers: Record<string, string>, signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(url, { signal, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching manifest`);
  return (await res.text()) ?? '';
}

async function downloadSegment(
  url: string,
  destPath: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error('Cancelled');
  const donePath = `${destPath}.done`;
  const segmentIdentity = `${url}\n${headers['Range'] ?? ''}`;
  const existing = await FileSystem.getInfoAsync(destPath);
  const done = await FileSystem.getInfoAsync(donePath);
  if (existing.exists && (existing.size ?? 0) > 0 && done.exists) {
    try {
      if (await FileSystem.readAsStringAsync(donePath) === segmentIdentity) {
        debugLog('[downloadSegment] skipping existing:', destPath.split('/').pop(), 'size:', existing.size);
        return;
      }
    } catch {}
  }
  if (existing.exists || done.exists) {
    try { await FileSystem.deleteAsync(destPath, { idempotent: true }); } catch {}
    try { await FileSystem.deleteAsync(donePath, { idempotent: true }); } catch {}
  }
  debugLog('[downloadSegment] starting:', url.split('?')[0].split('/').pop(), 'range:', headers['Range']);
  let lastErr: Error = new Error('Segment download failed');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new Error('Cancelled');
    try {
      // Race the download against a stall timeout so a frozen CDN connection
      // does not block the whole batch indefinitely.
      const resumable = FileSystem.createDownloadResumable(url, destPath, { headers });
      const downloadPromise = resumable.downloadAsync();
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      const stallPromise = new Promise<never>((_, reject) => {
        stallTimer = setTimeout(() => {
          resumable.pauseAsync().catch(() => {});
          reject(new Error('Segment stalled'));
        }, SEGMENT_STALL_MS);
      });
      const result = await Promise.race([downloadPromise, stallPromise]).finally(() => {
        if (stallTimer) clearTimeout(stallTimer);
      });
      if (signal?.aborted) {
        try { await FileSystem.deleteAsync(destPath, { idempotent: true }); } catch {}
        throw new Error('Cancelled');
      }
      if (!result || result.status < 200 || result.status >= 300) {
        throw new Error(`HTTP ${result?.status ?? 'unknown'} downloading segment`);
      }
      const info = await FileSystem.getInfoAsync(destPath);
      if (!info.exists || (info.size ?? 0) === 0) {
        throw new Error(`Empty segment - ${url.split('?')[0].split('/').pop()}`);
      }
      await FileSystem.writeAsStringAsync(donePath, segmentIdentity);
      debugLog('[downloadSegment] success:', destPath.split('/').pop(), 'size:', info.size);
      return;
    } catch (err: any) {
      lastErr = err as Error;
      if (signal?.aborted || lastErr.message === 'Cancelled') throw lastErr;
      try { await FileSystem.deleteAsync(destPath, { idempotent: true }); } catch {}
      try { await FileSystem.deleteAsync(donePath, { idempotent: true }); } catch {}
      if (attempt < 2) {
        debugLog('[downloadSegment] retrying after error:', lastErr.message);
        await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
      }
    }
  }
  console.error('[downloadSegment] failed after 3 attempts:', lastErr.message);
  try { await FileSystem.deleteAsync(destPath, { idempotent: true }); } catch {}
  try { await FileSystem.deleteAsync(donePath, { idempotent: true }); } catch {}
  throw lastErr;
}

function segmentBatchSize(segments: string[], byteRanges?: (string | null)[]): number {
  const hasByteRanges = Boolean(byteRanges?.some(Boolean));
  if (!hasByteRanges) return SEGMENT_BATCH;

  // Byte-range HLS often represents many logical segments as ranges of one
  // large media object. On physical iOS, many simultaneous Range requests to
  // the same URL can leave NSURLSession connections parked until our stall
  // timer fires. Keep those shared-object playlists serial; use a modest batch
  // only when ranges are spread across separate objects.
  const uniqueUrls = new Set(segments.map((url) => url.split('#')[0]));
  return uniqueUrls.size < segments.length ? SHARED_BYTE_RANGE_SEGMENT_BATCH : BYTE_RANGE_SEGMENT_BATCH;
}

async function muxSegments(
  taskId: string,
  init: LocalSegment | undefined,
  segPaths: LocalSegment[],
  isFmp4: boolean,
  onProgress?: (done: number, total: number) => void,
): Promise<string> {
  const ext = isFmp4 ? 'mp4' : 'ts';
  const outFile = new File(Paths.document, 'downloads', taskId, `video.${ext}`);
  outFile.create({ intermediates: true, overwrite: true });

  debugLog(`[muxSegments] Started muxing ${segPaths.length} segments into video.${ext}`);

  const append = async (segment: LocalSegment) => {
    if (segment.keyPath && segment.ivHex) {
      await appendDecryptedSegment(segment.path, outFile.uri, segment.keyPath, segment.ivHex);
      return;
    }
    const bytes = await new File(segment.path).bytes();
    outFile.write(bytes, { append: true });
  };

  if (init) {
    debugLog(`[muxSegments] Appending init segment: ${init.path}`);
    await append(init);
  }

  for (let i = 0; i < segPaths.length; i++) {
    if (i % 10 === 0 || i === segPaths.length - 1) {
      debugLog(`[muxSegments] Appending segment ${i + 1}/${segPaths.length}`);
    }
    await append(segPaths[i]);
    onProgress?.(i + 1, segPaths.length);
  }

  if (outFile.size === 0) throw new Error('Output file is empty - segments may be corrupted or the URL expired');
  debugLog(`[muxSegments] Completed. Output size: ${outFile.size}`);
  if (isFmp4) return outFile.uri;

  // Photos rejects .ts files, so rewrap as mp4. If the stream holds something
  // the remuxer can't carry over, the .ts is still a complete, playable video.
  const mp4File = new File(Paths.document, 'downloads', taskId, 'video.mp4');
  try {
    await remuxTsToMp4(outFile.uri, mp4File.uri);
    if (!mp4File.exists || mp4File.size === 0) throw new Error('Remuxed file is empty');
  } catch (err) {
    debugWarn('[muxSegments] Keeping .ts, mp4 remux failed:', (err as Error).message);
    return outFile.uri;
  }
  outFile.delete();
  return mp4File.uri;
}

/** IV for a segment: the explicit IV attribute, else its media sequence number (RFC 8216 §5.2). */
export function segmentIvHex(key: HLSKey, sequence: number): string {
  const hex = key.iv ? key.iv.replace(/^0x/i, '') : sequence.toString(16);
  return hex.padStart(32, '0');
}

export async function downloadHLS(
  media: DetectedMedia,
  taskId: string,
  opts: DownloadOptions = {},
): Promise<string> {
  const { signal, onProgress, onStatus } = opts;

  onStatus?.('fetching_manifest');

  const ua = media.userAgent || 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36';

  const taskDir = getTaskDir(taskId);
  await FileSystem.makeDirectoryAsync(taskDir, { intermediates: true });

  // When the extractor stored headers (e.g. YouTube CDN context), use them verbatim.
  // Otherwise build from session cookies — skip cookies for googlevideo.com CDN URLs.
  const makeResolvedHeaders = async (url: string): Promise<Record<string, string>> => {
    const skipCookies = /googlevideo\.com\//i.test(url);
    if (media.httpHeaders) {
      const headers = { ...media.httpHeaders };
      const hasCookie = Object.keys(headers).some((k) => k.toLowerCase() === 'cookie');
      if (!hasCookie && !skipCookies) {
        const cookies = await extractSessionCookies(media.pageUrl);
        if (cookies) headers['Cookie'] = cookies;
      }
      return headers;
    }
    return makeHeaders(skipCookies ? '' : await extractSessionCookies(media.pageUrl), ua, media.pageUrl);
  };
  const resolvedHeaders = await makeResolvedHeaders(media.url);

  // Fetch a manifest URL, retrying once with a refreshed URL on 403.
  const fetchManifest = async (url: string): Promise<{ raw: string; url: string }> => {
    try {
      return { raw: await fetchText(url, resolvedHeaders, signal), url };
    } catch (err) {
      if (opts.onTokenExpired && /HTTP 403/i.test(String(err))) {
        const freshUrl = await opts.onTokenExpired(url);
        if (freshUrl) return { raw: await fetchText(freshUrl, resolvedHeaders, signal), url: freshUrl };
      }
      throw err;
    }
  };

  let { raw, url: playlistUrl } = await fetchManifest(media.url);

  // Every HLS playlist MUST begin with #EXTM3U (RFC 8216 §4.1).
  // An HTML error page or CDN redirect page that leaks into media detection
  // would otherwise have every non-# line parsed as a segment URL — including
  // HTML tags with '<' characters — causing iOS NSURLRequest to reject the
  // "segment URL" with a native error rather than a clear HTTP status.
  if (!raw.trimStart().startsWith('#EXTM3U')) {
    throw new Error('Not a valid HLS manifest (missing #EXTM3U)');
  }

  if (raw.includes('#EXT-X-STREAM-INF')) {
    const variant = parseMaster(raw, playlistUrl);
    if (!variant) throw new Error('No variant streams in master playlist');
    ({ raw, url: playlistUrl } = await fetchManifest(variant));
    if (!raw.trimStart().startsWith('#EXTM3U')) {
      throw new Error('Not a valid HLS media playlist (missing #EXTM3U)');
    }
  }

  if (signal?.aborted) throw new Error('Cancelled');

  const { segments, byteRanges, mediaSequence, keys, initSegmentUrl, initKey, isFmp4 } =
    parseMedia(raw, playlistUrl);

  if (segments.length === 0) throw new Error('No segments found in playlist');

  // Only whole-segment AES-128 can be decrypted here. Fail before downloading
  // rather than "completing" with ciphertext or a bare playlist file.
  const allKeys = [...keys, initKey].filter((k): k is HLSKey => !!k);
  const unsupported = allKeys.find((k) => k.method !== 'AES-128');
  if (unsupported) throw new Error(`Unsupported HLS encryption: ${unsupported.method}`);

  const keyPaths = new Map<string, string>();
  for (const { uri } of allKeys) {
    if (keyPaths.has(uri)) continue;
    const keyPath = `${taskDir}enc${keyPaths.size}.key`;
    await downloadSegment(uri, keyPath, resolvedHeaders, signal);
    keyPaths.set(uri, keyPath);
  }
  const toLocalSegment = (path: string, key: HLSKey | undefined, sequence: number): LocalSegment =>
    key ? { path, keyPath: keyPaths.get(key.uri), ivHex: segmentIvHex(key, sequence) } : { path };

  let localInit: LocalSegment | undefined;
  if (initSegmentUrl) {
    localInit = toLocalSegment(`${taskDir}init.mp4`, initKey, mediaSequence);
    await downloadSegment(initSegmentUrl, localInit.path, resolvedHeaders, signal);
  }

  onStatus?.('downloading');
  onProgress?.(0, segments.length);

  const segExt = isFmp4 ? 'm4s' : 'ts';
  const segPaths: string[] = new Array(segments.length);

  const batchSize = segmentBatchSize(segments, byteRanges);
  const batchCount = Math.ceil(segments.length / batchSize);

  for (let i = 0; i < segments.length; i += batchSize) {
    if (signal?.aborted) throw new Error('Cancelled');
    const batch = segments.slice(i, i + batchSize);
    debugLog(`[downloadHLS] starting batch ${i / batchSize + 1}/${batchCount}`);
    await Promise.all(batch.map((url, j) => {
      const idx = i + j;
      const br = byteRanges?.[idx];
      segPaths[idx] = `${taskDir}seg${String(idx).padStart(6, '0')}.${segExt}`;

      let segmentHeaders = resolvedHeaders;
      if (br) {
        const parts = br.split('@');
        const length = parseInt(parts[0], 10);
        const offset = parseInt(parts[1], 10);
        segmentHeaders = {
          ...resolvedHeaders,
          'Range': `bytes=${offset}-${offset + length - 1}`,
        };
      }
      return downloadSegment(url, segPaths[idx], segmentHeaders, signal);
    }));
    debugLog(`[downloadHLS] finished batch ${i / batchSize + 1}/${batchCount}`);
    onProgress?.(Math.min(i + batchSize, segments.length), segments.length);
  }

  onStatus?.('assembling');

  return muxSegments(
    taskId,
    localInit,
    segPaths.map((path, i) => toLocalSegment(path, keys[i], mediaSequence + i)),
    isFmp4,
    (done, total) => onProgress?.(done, total),
  );
}

export async function deleteDownload(taskId: string): Promise<void> {
  try {
    const dir = getTaskDir(taskId);
    const info = await FileSystem.getInfoAsync(dir);
    if (info.exists) await FileSystem.deleteAsync(dir, { idempotent: true });
  } catch {}
}

// Everything a downloader writes on the way to the finished video: HLS and DASH
// segments, init segments, keys and their resume markers.
const DOWNLOAD_PIECE = /^(?:(?:\w+_)?(?:seg\d+\.(?:ts|m4s)|init\.mp4)|enc\d*\.key)(?:\.done)?$/;

/**
 * Remove the pieces a completed download was assembled from. Does nothing unless
 * the finished video exists; older encrypted downloads ended in a playlist.m3u8
 * whose segments are the only copy of the video, so those are left alone.
 */
export async function removeDownloadPieces(finishedPath: string): Promise<void> {
  try {
    if (!/\/downloads\/[^/]+\/[^/]+$/.test(finishedPath) || /\.m3u8$/i.test(finishedPath)) return;
    const finished = await FileSystem.getInfoAsync(finishedPath);
    if (!finished.exists || (finished.size ?? 0) === 0) return;

    const dir = finishedPath.slice(0, finishedPath.lastIndexOf('/') + 1);
    const pieces = (await FileSystem.readDirectoryAsync(dir))
      .filter((name) => DOWNLOAD_PIECE.test(name) && !finishedPath.endsWith(`/${name}`));
    for (const name of pieces) {
      await FileSystem.deleteAsync(dir + name, { idempotent: true });
    }
    if (pieces.length > 0) debugLog(`[removeDownloadPieces] removed ${pieces.length} files from`, dir);
  } catch (err) {
    debugWarn('[removeDownloadPieces] failed:', (err as Error).message);
  }
}
