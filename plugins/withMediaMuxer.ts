/**
 * Expo Config Plugin — iOS Native Media Muxer
 *
 * Writes a Swift + ObjC bridge into the main app target that exposes a
 * `MediaMuxerModule.mux(videoPath, audioPath, outputPath)` JS function.
 * Implementation uses AVAssetExportSession with the Passthrough preset for
 * a lossless `-c copy` style merge of the video and audio tracks.
 *
 * Mirrors the Android `MediaMuxerModule.kt`. Both modules export the same JS
 * name (`MediaMuxerModule`) so `src/lib/ffmpegMux.ts` is platform-agnostic.
 *
 * Usage: add './plugins/withMediaMuxer' to plugins[] in app.config.ts
 * Then run: npx expo prebuild --platform ios
 */

import {
  ConfigPlugin,
  withXcodeProject,
  createRunOncePlugin,
} from '@expo/config-plugins';
import * as fs   from 'fs';
import * as path from 'path';

// ── Native source ──────────────────────────────────────────────────────────────

const SWIFT_SOURCE = `\
import Foundation
import AVFoundation
import CommonCrypto
import React

@objc(MediaMuxerModule)
class MediaMuxerModule: NSObject {

  @objc static func requiresMainQueueSetup() -> Bool { return false }

  /// Mux a video-only file + an audio-only file into a single mp4 with no
  /// re-encoding (AVAssetExportPresetPassthrough). Mirrors Android's
  /// MediaMuxer-based implementation.
  @objc(mux:audioPath:outputPath:resolver:rejecter:)
  func mux(_ videoPath: String,
           audioPath: String,
           outputPath: String,
           resolver: @escaping RCTPromiseResolveBlock,
           rejecter: @escaping RCTPromiseRejectBlock) {

    let videoURL  = URL(fileURLWithPath: Self.stripScheme(videoPath))
    let audioURL  = URL(fileURLWithPath: Self.stripScheme(audioPath))
    let outputURL = URL(fileURLWithPath: Self.stripScheme(outputPath))

    try? FileManager.default.removeItem(at: outputURL)

    let composition = AVMutableComposition()
    let videoAsset  = AVURLAsset(url: videoURL)
    let audioAsset  = AVURLAsset(url: audioURL)

    let videoTracks = videoAsset.tracks(withMediaType: .video)
    let audioTracks = audioAsset.tracks(withMediaType: .audio)

    guard let srcVideo = videoTracks.first else {
      rejecter("MUX_NO_VIDEO", "No video track in \\(videoURL.lastPathComponent)", nil); return
    }
    guard let srcAudio = audioTracks.first else {
      rejecter("MUX_NO_AUDIO", "No audio track in \\(audioURL.lastPathComponent)", nil); return
    }

    // Clamp to the shorter of the two so AVAssetExportSession doesn't pad silence/freeze frames.
    let dur = CMTimeMinimum(videoAsset.duration, audioAsset.duration)
    let range = CMTimeRange(start: .zero, duration: dur)

    guard let dstVideo = composition.addMutableTrack(
      withMediaType: .video,
      preferredTrackID: kCMPersistentTrackID_Invalid) else {
      rejecter("MUX_ADD_VIDEO", "Could not add video composition track", nil); return
    }
    guard let dstAudio = composition.addMutableTrack(
      withMediaType: .audio,
      preferredTrackID: kCMPersistentTrackID_Invalid) else {
      rejecter("MUX_ADD_AUDIO", "Could not add audio composition track", nil); return
    }

    do {
      try dstVideo.insertTimeRange(range, of: srcVideo, at: .zero)
      try dstAudio.insertTimeRange(range, of: srcAudio, at: .zero)
    } catch {
      rejecter("MUX_INSERT", "insertTimeRange failed: \\(error.localizedDescription)", error)
      return
    }

    guard let export = AVAssetExportSession(
      asset: composition,
      presetName: AVAssetExportPresetPassthrough) else {
      rejecter("MUX_EXPORT_INIT", "Could not create AVAssetExportSession", nil); return
    }
    export.outputURL = outputURL
    export.outputFileType = .mp4
    export.shouldOptimizeForNetworkUse = true

    export.exportAsynchronously {
      switch export.status {
      case .completed:
        resolver(outputURL.path)
      case .failed, .cancelled:
        let msg = export.error?.localizedDescription ?? "status \\(export.status.rawValue)"
        rejecter("MUX_EXPORT", "Export failed: \\(msg)", export.error)
      default:
        rejecter("MUX_EXPORT", "Unexpected export status: \\(export.status.rawValue)", nil)
      }
    }
  }

  /// Decrypt one AES-128-CBC (PKCS#7) HLS segment and append it to outputPath.
  @objc(appendDecrypted:outputPath:keyPath:ivHex:resolver:rejecter:)
  func appendDecrypted(_ inputPath: String,
                       outputPath: String,
                       keyPath: String,
                       ivHex: String,
                       resolver: @escaping RCTPromiseResolveBlock,
                       rejecter: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        try autoreleasepool {
          try Self.decryptAndAppend(
            input: URL(fileURLWithPath: Self.stripScheme(inputPath)),
            output: URL(fileURLWithPath: Self.stripScheme(outputPath)),
            keyFile: URL(fileURLWithPath: Self.stripScheme(keyPath)),
            ivHex: ivHex)
        }
        resolver(nil)
      } catch {
        rejecter("DECRYPT_ERROR", error.localizedDescription, error)
      }
    }
  }

  /// Losslessly remux an H.264/AAC .ts file into an .mp4 that Photos accepts.
  @objc(remuxTsToMp4:outputPath:resolver:rejecter:)
  func remuxTsToMp4(_ inputPath: String,
                    outputPath: String,
                    resolver: @escaping RCTPromiseResolveBlock,
                    rejecter: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        try TSRemuxer.remux(input: URL(fileURLWithPath: Self.stripScheme(inputPath)),
                            output: URL(fileURLWithPath: Self.stripScheme(outputPath)))
        resolver(nil)
      } catch {
        rejecter("REMUX_ERROR", error.localizedDescription, error)
      }
    }
  }

  private static func decryptError(_ message: String) -> NSError {
    return NSError(domain: "MediaMuxerModule", code: 1,
                   userInfo: [NSLocalizedDescriptionKey: message])
  }

  static func decryptAndAppend(input: URL, output: URL, keyFile: URL, ivHex: String) throws {
    let key = try Data(contentsOf: keyFile)
    guard key.count == kCCKeySizeAES128 else {
      throw decryptError("Invalid HLS key (\\(key.count) bytes, expected 16)")
    }
    let hex = Array(ivHex)
    let iv = stride(from: 0, to: hex.count - 1, by: 2).compactMap {
      UInt8(String(hex[$0...($0 + 1)]), radix: 16)
    }
    guard hex.count == 32, iv.count == kCCBlockSizeAES128 else {
      throw decryptError("Invalid HLS IV")
    }

    let encrypted = try Data(contentsOf: input)
    var plain = Data(count: encrypted.count + kCCBlockSizeAES128)
    let capacity = plain.count
    var written = 0
    let status = plain.withUnsafeMutableBytes { out in
      encrypted.withUnsafeBytes { src in
        key.withUnsafeBytes { k in
          CCCrypt(CCOperation(kCCDecrypt), CCAlgorithm(kCCAlgorithmAES),
                  CCOptions(kCCOptionPKCS7Padding),
                  k.baseAddress, key.count, iv,
                  src.baseAddress, encrypted.count,
                  out.baseAddress, capacity, &written)
        }
      }
    }
    guard status == kCCSuccess else {
      throw decryptError("Segment decryption failed (status \\(status))")
    }
    plain.count = written

    let handle = try FileHandle(forWritingTo: output)
    defer { try? handle.close() }
    try handle.seekToEnd()
    try handle.write(contentsOf: plain)
  }

  private static func stripScheme(_ p: String) -> String {
    return p.hasPrefix("file://") ? String(p.dropFirst(7)) : p
  }
}
`;

const OBJC_BRIDGE = `\
#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(MediaMuxerModule, NSObject)
RCT_EXTERN_METHOD(mux:(NSString *)videoPath
                  audioPath:(NSString *)audioPath
                  outputPath:(NSString *)outputPath
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(appendDecrypted:(NSString *)inputPath
                  outputPath:(NSString *)outputPath
                  keyPath:(NSString *)keyPath
                  ivHex:(NSString *)ivHex
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(remuxTsToMp4:(NSString *)inputPath
                  outputPath:(NSString *)outputPath
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
@end
`;

// ── File helpers ──────────────────────────────────────────────────────────────

const SUBDIR = 'MediaMuxer';
const SWIFT_FILE = 'MediaMuxerModule.swift';
const OBJC_FILE  = 'MediaMuxerModule.m';
// Plain Swift source kept next to this plugin and copied in as is.
const REMUXER_FILE = 'TSRemuxer.swift';

function writeMuxerFiles(projectRoot: string): void {
  const dir = path.join(projectRoot, 'ios', SUBDIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SWIFT_FILE), SWIFT_SOURCE);
  fs.writeFileSync(path.join(dir, OBJC_FILE),  OBJC_BRIDGE);
  fs.copyFileSync(path.join(__dirname, 'ios', REMUXER_FILE), path.join(dir, REMUXER_FILE));
}

// ── Xcode project manipulation ────────────────────────────────────────────────

function addToXcodeProject(project: any, appTargetName: string): void {
  const targetKey = project.findTargetKey(appTargetName);
  if (!targetKey) {
    throw new Error(`[withMediaMuxer] could not find app target "${appTargetName}"`);
  }

  const groups = project.hash.project.objects.PBXGroup;
  let groupUuid = Object.keys(groups).find((key) => {
    const entry = groups[key];
    return typeof entry === 'object' && (entry.name === SUBDIR || entry.path === SUBDIR);
  });
  if (!groupUuid) {
    const groupResult = project.addPbxGroup([], SUBDIR, SUBDIR);
    groupUuid = groupResult.uuid;
    const mainGroupUuid: string = project.getFirstProject().firstProject.mainGroup;
    project.addToPbxGroup(groupUuid, mainGroupUuid);
  }

  const sources = project.pbxSourcesBuildPhaseObj(targetKey);
  const allFiles = project.pbxFileReferenceSection();
  for (const filename of [SWIFT_FILE, OBJC_FILE, REMUXER_FILE]) {
    if (sources.files.some((file: any) => file.comment === `${filename} in Sources`)) continue;
    const existingRef = Object.keys(allFiles).find((key) => {
      const entry = allFiles[key];
      return typeof entry === 'object' && String(entry.path || '').includes(filename);
    });
    if (existingRef) {
      const file = {
        basename: filename,
        group: 'Sources',
        fileRef: existingRef,
        target: targetKey,
        uuid: project.generateUuid(),
      };
      project.addToPbxBuildFileSection(file);
      project.addToPbxSourcesBuildPhase(file);
    } else {
      project.addSourceFile(filename, { target: targetKey }, groupUuid);
    }
  }
}

// ── Plugin definition ─────────────────────────────────────────────────────────

const withMediaMuxerPlugin: ConfigPlugin = (config) => {
  return withXcodeProject(config, async (cfg) => {
    const projectRoot = cfg.modRequest.projectRoot;
    const appTarget   = cfg.modRequest.projectName ?? 'FCDownloader';

    writeMuxerFiles(projectRoot);
    addToXcodeProject(cfg.modResults, appTarget);

    return cfg;
  });
};

export default createRunOncePlugin(withMediaMuxerPlugin, 'withMediaMuxer', '1.0.0');
