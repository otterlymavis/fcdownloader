/**
 * Native muxing of separate video + audio files into one mp4.
 *
 * Android: stdlib MediaMuxer (see android/.../MediaMuxerModule.kt).
 * iOS:     AVAssetExportSession (see plugins/withMediaMuxer.ts).
 *
 * No external native libraries — both platform implementations use OS media
 * APIs to do a lossless `-c copy` style copy of the sample streams. Compatible
 * containers required (mp4/m4a — both standard for YouTube adaptive formats).
 */
import { NativeModules, Platform } from 'react-native';

const { MediaMuxerModule } = NativeModules as {
  MediaMuxerModule?: {
    mux(videoPath: string, audioPath: string, outputPath: string): Promise<string>;
    appendDecrypted?(inputPath: string, outputPath: string, keyPath: string, ivHex: string): Promise<void>;
    remuxTsToMp4?(inputPath: string, outputPath: string): Promise<void>;
  };
};

export class MuxNotSupportedError extends Error {
  constructor(msg: string) { super(msg); this.name = 'MuxNotSupportedError'; }
}

/** Mux `videoPath` (video track) + `audioPath` (audio track) → `outputPath` mp4. */
export async function muxVideoAudio(
  videoPath: string,
  audioPath: string,
  outputPath: string,
): Promise<void> {
  if ((Platform.OS !== 'android' && Platform.OS !== 'ios') || !MediaMuxerModule) {
    throw new MuxNotSupportedError(
      `Mux not supported on ${Platform.OS}. Add a native MediaMuxer module ` +
      `or accept the video-only file.`,
    );
  }
  await MediaMuxerModule.mux(videoPath, audioPath, outputPath);
}

/** Decrypt an AES-128-CBC HLS segment and append the plaintext to `outputPath`. */
export async function appendDecryptedSegment(
  inputPath: string,
  outputPath: string,
  keyPath: string,
  ivHex: string,
): Promise<void> {
  if (!MediaMuxerModule?.appendDecrypted) {
    throw new MuxNotSupportedError('Encrypted HLS needs a newer app build (native decryption is missing).');
  }
  await MediaMuxerModule.appendDecrypted(inputPath, outputPath, keyPath, ivHex);
}

/** Losslessly remux an H.264/AAC MPEG-TS file into an mp4 that Photos accepts. */
export async function remuxTsToMp4(inputPath: string, outputPath: string): Promise<void> {
  if (!MediaMuxerModule?.remuxTsToMp4) {
    throw new MuxNotSupportedError('Converting .ts to .mp4 needs a newer app build.');
  }
  await MediaMuxerModule.remuxTsToMp4(inputPath, outputPath);
}
