import AVFoundation
import Foundation

/// Lossless MPEG-TS → MP4 remux for H.264 + AAC (what HLS .ts segments carry).
///
/// AVFoundation cannot open a local .ts file, and Photos rejects them, so this
/// demuxes the stream itself and passes the untouched samples to AVAssetWriter.
/// Anything else (HEVC, AC-3, MP3…) throws, and the caller keeps the .ts file.
///
/// Copied into the iOS project by plugins/withMediaMuxer — edit it there.
final class TSRemuxer {

  static func remux(input: URL, output: URL) throws {
    try? FileManager.default.removeItem(at: output)
    let remuxer = try TSRemuxer(input: input, output: output)
    do {
      try remuxer.run()
    } catch {
      if remuxer.writer.status == .writing { remuxer.writer.cancelWriting() }
      try? FileManager.default.removeItem(at: output)
      throw error
    }
  }

  // MARK: State

  /// All timestamps are in the 90 kHz MPEG clock.
  private static let clock: Int64 = 90_000
  private static let packetSize = 188
  /// Samples held while the writer waits for the other track to catch up.
  private static let maxQueuedBytes = 128 * 1024 * 1024
  /// A timestamp step outside this range is a splice (e.g. an ad), not jitter.
  private static let maxBackwardStep = clock
  private static let maxForwardStep = 10 * clock

  private struct Epoch { let base: Int64; let offset: Int64 }

  private final class Track {
    var pid = -1
    var pes = [UInt8]()
    var lastRaw: Int64?
    var epoch = 0
    var end: Int64 = 0
    var queue: [CMSampleBuffer] = []
    var head = 0
    var queuedBytes = 0
    var input: AVAssetWriterInput?
    var format: CMFormatDescription?

    var next: CMSampleBuffer? { return head < queue.count ? queue[head] : nil }
    func pop() {
      queuedBytes -= CMSampleBufferGetTotalSampleSize(queue[head])
      head += 1
      if head > 256 { queue.removeFirst(head); head = 0 }
    }
  }

  private struct VideoSample {
    let data: [UInt8]
    let pts: Int64
    let dts: Int64
    let sync: Bool
    let format: CMFormatDescription
  }

  private let file: FileHandle
  private let writer: AVAssetWriter
  private let video = Track()
  private let audio = Track()
  private var pmtPid = -1
  private var epochs: [Epoch] = []
  private var started = false

  private var spsList: [[UInt8]] = []
  private var ppsList: [[UInt8]] = []
  /// Access unit still being collected, as raw Annex B bytes.
  private var unit = [UInt8]()
  private var unitTime: (pts: Int64, dts: Int64)?
  private var usesDelimiters = false
  private var pendingVideo: VideoSample?
  private var lastVideoDts: Int64 = -1
  private var lastVideoDuration: Int64 = 3_000

  private var aacRemainder = [UInt8]()
  private var adtsConfig: [UInt8] = []
  private var audioRate: Int64 = 0
  /// Next audio timestamp, counted in samples so rounding never accumulates.
  private var audioClock: Int64?

  private init(input: URL, output: URL) throws {
    file = try FileHandle(forReadingFrom: input)
    writer = try AVAssetWriter(outputURL: output, fileType: .mp4)
  }

  private static func failure(_ message: String) -> NSError {
    return NSError(domain: "TSRemuxer", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
  }

  // MARK: Main loop

  private func run() throws {
    defer { try? file.close() }
    var carry = [UInt8]()
    while true {
      let done: Bool = try autoreleasepool {
        guard let chunk = try file.read(upToCount: 1024 * 1024), !chunk.isEmpty else { return true }
        carry.append(contentsOf: chunk)
        let used = try parsePackets(carry)
        carry.removeFirst(used)
        try pump(finishing: false)
        return false
      }
      if done { break }
    }

    try flushPes(video)
    try flushPes(audio)
    try finishUnit()
    try emitPendingVideo(nextDts: nil)
    try pump(finishing: true)

    let finished = DispatchSemaphore(value: 0)
    writer.finishWriting { finished.signal() }
    finished.wait()
    guard writer.status == .completed else {
      throw writer.error ?? Self.failure("MP4 writer did not complete")
    }
  }

  /// Hand queued samples to the writer. While reading, stop as soon as it wants
  /// samples we do not have yet; when finishing, wait until everything is taken.
  private func pump(finishing: Bool) throws {
    if !started {
      let audioReady = audio.pid < 0 || audio.format != nil
      let gaveUpOnAudio = finishing || video.queuedBytes > Self.maxQueuedBytes / 2
      guard video.format != nil, video.next != nil, audioReady || gaveUpOnAudio else {
        if finishing { throw Self.failure("No H.264 video found in stream") }
        return
      }
      try startWriter()
    }

    let tracks = [video, audio].filter { $0.input != nil }
    while true {
      var progressed = false
      for track in tracks {
        guard let input = track.input else { continue }
        while let sample = track.next, input.isReadyForMoreMediaData {
          guard input.append(sample) else {
            throw writer.error ?? Self.failure("MP4 writer rejected a sample")
          }
          track.pop()
          progressed = true
        }
        if finishing, track.next == nil {
          input.markAsFinished()
          track.input = nil
          progressed = true
        }
      }
      if writer.status == .failed { throw writer.error ?? Self.failure("MP4 writer failed") }
      if finishing {
        if tracks.allSatisfy({ $0.input == nil }) { return }
        if !progressed { usleep(2_000) }
      } else if !progressed {
        // Blocked either on data we have not read yet, or on the writer itself.
        if tracks.contains(where: { $0.next == nil }) {
          if tracks.reduce(0, { $0 + $1.queuedBytes }) > Self.maxQueuedBytes {
            throw Self.failure("Audio and video are too far apart to interleave")
          }
          return
        }
        usleep(2_000)
      }
    }
  }

  private func startWriter() throws {
    for (track, type) in [(video, AVMediaType.video), (audio, AVMediaType.audio)] {
      guard let format = track.format else { continue }
      let input = AVAssetWriterInput(mediaType: type, outputSettings: nil, sourceFormatHint: format)
      input.expectsMediaDataInRealTime = false
      if type == .video { input.mediaTimeScale = CMTimeScale(Self.clock) }
      guard writer.canAdd(input) else { throw Self.failure("MP4 writer rejected the \(type.rawValue) format") }
      writer.add(input)
      track.input = input
    }
    guard writer.startWriting() else {
      throw writer.error ?? Self.failure("Could not start MP4 writer")
    }
    let starts = [video, audio].compactMap { $0.next.map(CMSampleBufferGetPresentationTimeStamp) }
    writer.startSession(atSourceTime: starts.reduce(starts[0], CMTimeMinimum))
    started = true
  }

  // MARK: Transport stream

  /// Parses whole packets and returns the number of bytes consumed.
  private func parsePackets(_ bytes: [UInt8]) throws -> Int {
    let size = Self.packetSize
    var pos = 0
    try bytes.withUnsafeBufferPointer { p in
      while pos + size <= p.count {
        guard p[pos] == 0x47, pos + size == p.count || p[pos + size] == 0x47 else {
          pos += 1  // lost sync: scan for the next packet
          continue
        }
        try parsePacket(UnsafeBufferPointer(rebasing: p[pos..<(pos + size)]))
        pos += size
      }
    }
    return pos
  }

  private func parsePacket(_ p: UnsafeBufferPointer<UInt8>) throws {
    let unitStart = p[1] & 0x40 != 0
    let pid = Int(p[1] & 0x1F) << 8 | Int(p[2])
    let control = p[3] >> 4 & 0x3
    guard control & 1 != 0 else { return }  // no payload
    let start = control == 3 ? 5 + Int(p[4]) : 4
    guard start < p.count else { return }
    let payload = UnsafeBufferPointer(rebasing: p[start...])

    if pid == 0 {
      if unitStart { parsePat(payload) }
    } else if pid == pmtPid {
      if unitStart { try parsePmt(payload) }
    } else if let track = pid == video.pid ? video : pid == audio.pid ? audio : nil {
      if unitStart { try flushPes(track) }
      if unitStart || !track.pes.isEmpty { track.pes.append(contentsOf: payload) }
    }
  }

  private func parsePat(_ p: UnsafeBufferPointer<UInt8>) {
    let s = 1 + Int(p[0])
    guard s + 8 <= p.count, p[s] == 0 else { return }
    let end = min(s + 3 + (Int(p[s + 1] & 0x0F) << 8 | Int(p[s + 2])) - 4, p.count)
    var i = s + 8
    while i + 4 <= end {
      if p[i] != 0 || p[i + 1] != 0 {  // program 0 is the network table
        pmtPid = Int(p[i + 2] & 0x1F) << 8 | Int(p[i + 3])
        return
      }
      i += 4
    }
  }

  private func parsePmt(_ p: UnsafeBufferPointer<UInt8>) throws {
    let s = 1 + Int(p[0])
    guard s + 12 <= p.count, p[s] == 2 else { return }
    let end = min(s + 3 + (Int(p[s + 1] & 0x0F) << 8 | Int(p[s + 2])) - 4, p.count)
    var i = s + 12 + (Int(p[s + 10] & 0x0F) << 8 | Int(p[s + 11]))
    var videoPid = -1, audioPid = -1
    var unsupported: UInt8?
    while i + 5 <= end {
      let pid = Int(p[i + 1] & 0x1F) << 8 | Int(p[i + 2])
      switch p[i] {
      case 0x1B: if videoPid < 0 { videoPid = pid }
      case 0x0F: if audioPid < 0 { audioPid = pid }
      case 0x01, 0x02, 0x10, 0x24,                    // MPEG-1/2/4 video, HEVC
           0x03, 0x04, 0x11, 0x81, 0x87: unsupported = p[i]  // MP3, LATM, (E-)AC-3
      default: break                                  // ID3, captions, private data
      }
      i += 5 + (Int(p[i + 3] & 0x0F) << 8 | Int(p[i + 4]))
    }
    // Never silently drop the only video or audio track.
    if let type = unsupported, videoPid < 0 || audioPid < 0 {
      throw Self.failure("Unsupported stream type 0x\(String(type, radix: 16))")
    }
    for (track, pid) in [(video, videoPid), (audio, audioPid)] where pid >= 0 && pid != track.pid {
      try flushPes(track)
      track.pid = pid
    }
  }

  private func flushPes(_ track: Track) throws {
    let pes = track.pes
    track.pes.removeAll(keepingCapacity: true)
    guard pes.count > 9, pes[0] == 0, pes[1] == 0, pes[2] == 1 else { return }
    let body = 9 + Int(pes[8])
    guard body <= pes.count else { return }

    func timestamp(_ i: Int) -> Int64 {
      return Int64(pes[i] >> 1 & 0x07) << 30 | Int64(pes[i + 1]) << 22 |
        Int64(pes[i + 2] >> 1) << 15 | Int64(pes[i + 3]) << 7 | Int64(pes[i + 4] >> 1)
    }
    let pts: Int64? = pes[7] & 0x80 != 0 && body >= 14 ? timestamp(9) : nil
    let dts: Int64? = pes[7] & 0xC0 == 0xC0 && body >= 19 ? timestamp(14) : pts

    if track === video {
      try handleVideo(pes[body...], pts: pts, dts: dts)
    } else {
      try handleAudio(pes[body...], pts: pts)
    }
  }

  // MARK: Timeline

  /// Signed difference between two 33-bit timestamps, tolerating wraparound.
  private static func delta(_ a: Int64, _ b: Int64) -> Int64 {
    let wrap: Int64 = 1 << 33
    let d = (a - b) % wrap
    return d > wrap / 2 ? d - wrap : d < -wrap / 2 ? d + wrap : d
  }

  /// Maps a raw timestamp onto one continuous output timeline. Both tracks share
  /// each epoch's offset, so A/V sync survives splices.
  private func outputTime(_ raw: Int64, _ track: Track) -> Int64 {
    if epochs.isEmpty { epochs.append(Epoch(base: raw, offset: Self.clock * 10)) }
    if let last = track.lastRaw {
      let step = Self.delta(raw, last)
      if step < -Self.maxBackwardStep || step > Self.maxForwardStep {
        let latest = epochs.count - 1
        if track.epoch < latest, abs(Self.delta(raw, epochs[latest].base)) < Self.maxForwardStep {
          track.epoch = latest  // the other track already crossed this splice
        } else {
          epochs.append(Epoch(base: raw, offset: max(video.end, audio.end)))
          track.epoch = epochs.count - 1
        }
      }
    }
    track.lastRaw = raw
    let epoch = epochs[track.epoch]
    // Rebase long epochs so a stream longer than half the 33-bit range still maps.
    let distance = Self.delta(raw, epoch.base)
    if distance > Self.clock * 3_600 {
      epochs[track.epoch] = Epoch(base: raw, offset: epoch.offset + distance)
    }
    return epoch.offset + distance
  }

  // MARK: H.264

  /// PES packets need not line up with frames: bytes before the first access unit
  /// delimiter finish the previous frame, and the timestamp belongs to the next.
  private func handleVideo(_ data: ArraySlice<UInt8>, pts: Int64?, dts: Int64?) throws {
    let joinStart = max(unit.count - 3, 0)  // a start code may straddle the boundary
    unit.append(contentsOf: data)
    let delimiter = unit.withUnsafeBufferPointer { Self.firstDelimiter($0, from: joinStart) }
    if delimiter != nil { usesDelimiters = true }

    let boundary = delimiter ?? (usesDelimiters ? nil : unit.count - data.count)
    guard let start = boundary, let pts = pts, let dts = dts else { return }
    let next = Array(unit[start...])
    unit.removeSubrange(start...)
    try finishUnit()
    unit = next
    unitTime = (pts, dts)
  }

  private static func firstDelimiter(_ p: UnsafeBufferPointer<UInt8>, from: Int) -> Int? {
    var i = from
    while i + 3 < p.count {
      if p[i + 2] > 1 {
        i += 3
      } else if p[i] == 0, p[i + 1] == 0, p[i + 2] == 1, p[i + 3] & 0x1F == 9 {
        return i
      } else {
        i += 1
      }
    }
    return nil
  }

  private func finishUnit() throws {
    let data = unit
    unit.removeAll(keepingCapacity: true)
    guard let (pts, dts) = unitTime else { return }
    unitTime = nil
    var sample = [UInt8]()
    sample.reserveCapacity(data.count + 64)
    var sps: [[UInt8]] = [], pps: [[UInt8]] = []
    var idr = false

    data.withUnsafeBufferPointer { p in
      Self.forEachNal(p) { nal in
        switch nal[0] & 0x1F {
        case 7: if !sps.contains(where: { $0.elementsEqual(nal) }) { sps.append(Array(nal)) }
        case 8: if !pps.contains(where: { $0.elementsEqual(nal) }) { pps.append(Array(nal)) }
        case 9, 12: break  // access unit delimiter, filler
        case let type:
          if type == 5 { idr = true }
          let n = UInt32(nal.count)
          sample.append(contentsOf: [UInt8(n >> 24), UInt8(n >> 16 & 0xFF), UInt8(n >> 8 & 0xFF), UInt8(n & 0xFF)])
          sample.append(contentsOf: nal)
        }
      }
    }

    if !sps.isEmpty || !pps.isEmpty {
      let newSps = sps.isEmpty ? spsList : sps
      let newPps = sps.isEmpty ? ppsList + pps.filter { !ppsList.contains($0) } : (pps.isEmpty ? ppsList : pps)
      if newSps != spsList || newPps != ppsList {
        spsList = newSps
        ppsList = newPps
        if !spsList.isEmpty, !ppsList.isEmpty { video.format = try makeVideoFormat() }
      }
    }
    guard !sample.isEmpty else { return }
    let sync = idr || !sps.isEmpty
    guard let format = video.format, sync || pendingVideo != nil else { return }  // wait for a keyframe

    let mapped = outputTime(dts, video)
    let outDts = max(mapped, lastVideoDts + 1)
    let outPts = mapped + Self.delta(pts, dts)  // some encoders emit PTS < DTS; keep it
    try emitPendingVideo(nextDts: outDts)
    lastVideoDts = outDts
    video.end = max(video.end, outPts + lastVideoDuration)
    pendingVideo = VideoSample(data: sample, pts: outPts, dts: outDts, sync: sync, format: format)
  }

  private func emitPendingVideo(nextDts: Int64?) throws {
    guard let sample = pendingVideo else { return }
    pendingVideo = nil
    if let next = nextDts { lastVideoDuration = next - sample.dts }
    let timing = CMSampleTimingInfo(
      duration: CMTime(value: lastVideoDuration, timescale: CMTimeScale(Self.clock)),
      presentationTimeStamp: CMTime(value: sample.pts, timescale: CMTimeScale(Self.clock)),
      decodeTimeStamp: CMTime(value: sample.dts, timescale: CMTimeScale(Self.clock)))
    let buffer = try Self.makeSample(sample.data, format: sample.format, timing: timing, sizes: [sample.data.count])
    if !sample.sync,
       let list = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: true) as? [NSMutableDictionary] {
      list.first?[kCMSampleAttachmentKey_NotSync] = true
    }
    video.queue.append(buffer)
    video.queuedBytes += sample.data.count
  }

  /// Calls `body` with each NAL unit of an Annex B buffer.
  private static func forEachNal(_ p: UnsafeBufferPointer<UInt8>, _ body: (UnsafeBufferPointer<UInt8>) -> Void) {
    var i = 0, start = -1
    func finish(_ limit: Int) {
      var end = limit
      while end > start, p[end - 1] == 0 { end -= 1 }  // trailing_zero_8bits
      if start >= 0, end > start { body(UnsafeBufferPointer(rebasing: p[start..<end])) }
    }
    while i + 2 < p.count {
      if p[i + 2] > 1 {
        i += 3
      } else if p[i] == 0, p[i + 1] == 0, p[i + 2] == 1 {
        if start >= 0 { finish(i) }
        i += 3
        start = i
      } else {
        i += 1
      }
    }
    if start >= 0 { finish(p.count) }
  }

  private func makeVideoFormat() throws -> CMFormatDescription {
    let sets = spsList + ppsList
    let storage = sets.map { set -> UnsafeMutablePointer<UInt8> in
      let copy = UnsafeMutablePointer<UInt8>.allocate(capacity: set.count)
      copy.initialize(from: set, count: set.count)
      return copy
    }
    defer { storage.forEach { $0.deallocate() } }
    var format: CMFormatDescription?
    let status = CMVideoFormatDescriptionCreateFromH264ParameterSets(
      allocator: nil, parameterSetCount: sets.count,
      parameterSetPointers: storage.map { UnsafePointer($0) }, parameterSetSizes: sets.map { $0.count },
      nalUnitHeaderLength: 4, formatDescriptionOut: &format)
    guard status == noErr, let result = format else {
      throw Self.failure("Invalid H.264 parameter sets (\(status))")
    }
    return result
  }

  // MARK: AAC

  private static let sampleRates: [Int64] =
    [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000, 7_350]

  private func handleAudio(_ data: ArraySlice<UInt8>, pts: Int64?) throws {
    // A PES timestamp belongs to the first frame *starting* in it, which follows
    // whatever was left over from the previous one.
    let carried = aacRemainder.count
    let bytes = aacRemainder + data
    aacRemainder = []
    var pendingPts = pts.map { outputTime($0, audio) }

    var packets = [UInt8](), sizes = [Int]()
    var i = 0, framesToDrop = 0
    func flush() throws {
      guard !sizes.isEmpty, let format = audio.format, let start = audioClock else { return }
      let timing = CMSampleTimingInfo(
        duration: CMTime(value: 1024, timescale: CMTimeScale(audioRate)),
        presentationTimeStamp: CMTime(value: start, timescale: CMTimeScale(audioRate)),
        decodeTimeStamp: .invalid)
      audio.queue.append(try Self.makeSample(packets, format: format, timing: timing, sizes: sizes))
      audio.queuedBytes += packets.count
      let next = start + 1024 * Int64(sizes.count)
      audioClock = next
      audio.end = next * Self.clock / audioRate
      packets.removeAll(keepingCapacity: true)
      sizes.removeAll(keepingCapacity: true)
    }

    while i + 7 <= bytes.count {
      let rateIndex = Int(bytes[i + 2] >> 2 & 0x0F)
      guard bytes[i] == 0xFF, bytes[i + 1] & 0xF6 == 0xF0, rateIndex < Self.sampleRates.count else {
        i += 1
        continue
      }
      let header = bytes[i + 1] & 1 == 0 ? 9 : 7
      let length = Int(bytes[i + 3] & 0x03) << 11 | Int(bytes[i + 4]) << 3 | Int(bytes[i + 5] >> 5)
      guard length > header else { i += 1; continue }
      guard i + length <= bytes.count else { break }

      let objectType = bytes[i + 2] >> 6 + 1
      let channels = (bytes[i + 2] & 1) << 2 | bytes[i + 3] >> 6
      let config = [objectType << 3 | UInt8(rateIndex) >> 1, UInt8(rateIndex & 1) << 7 | channels << 3]
      if config != adtsConfig {
        try flush()
        let rate = Self.sampleRates[rateIndex]
        if let clock = audioClock { audioClock = clock * rate / audioRate }
        audioRate = rate
        adtsConfig = config
        audio.format = try Self.makeAudioFormat(config: config, rate: rate, channels: UInt32(channels))
      }

      if let time = pendingPts, i >= carried {
        pendingPts = nil
        let target = time * audioRate / Self.clock
        // Follow the running clock through jitter; on a real gap or overlap,
        // skip ahead or drop the duplicated frames so A/V never drifts.
        if let clock = audioClock {
          if target - clock > 2048 { try flush(); audioClock = target }
          if clock - target > 2048 { framesToDrop = Int((clock - target) / 1024) }
        } else {
          audioClock = target
        }
      }
      if framesToDrop > 0 {
        framesToDrop -= 1
      } else if audioClock != nil {
        packets.append(contentsOf: bytes[(i + header)..<(i + length)])
        sizes.append(length - header)
      }
      i += length
    }
    try flush()
    aacRemainder = Array(bytes[min(i, bytes.count)...])
  }

  private static func makeAudioFormat(config: [UInt8], rate: Int64, channels: UInt32) throws -> CMFormatDescription {
    var asbd = AudioStreamBasicDescription(
      mSampleRate: Float64(rate), mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: 0,
      mBytesPerPacket: 0, mFramesPerPacket: 1024, mBytesPerFrame: 0,
      mChannelsPerFrame: channels == 7 ? 8 : max(channels, 1), mBitsPerChannel: 0, mReserved: 0)
    // CoreMedia wants the AudioSpecificConfig wrapped in an MPEG-4 ES descriptor.
    let decoderInfo = [0x05, UInt8(config.count)] + config
    let decoderConfig = [0x04, UInt8(13 + decoderInfo.count), 0x40, 0x15] + [UInt8](repeating: 0, count: 11) + decoderInfo
    let cookie = [0x03, UInt8(3 + decoderConfig.count + 3), 0, 0, 0] + decoderConfig + [0x06, 0x01, 0x02]
    var format: CMFormatDescription?
    let status = CMAudioFormatDescriptionCreate(
      allocator: nil, asbd: &asbd, layoutSize: 0, layout: nil,
      magicCookieSize: cookie.count, magicCookie: cookie, extensions: nil, formatDescriptionOut: &format)
    guard status == noErr, let result = format else { throw failure("Invalid AAC format (\(status))") }
    return result
  }

  // MARK: Sample buffers

  private static func makeSample(
    _ data: [UInt8], format: CMFormatDescription, timing: CMSampleTimingInfo, sizes: [Int]
  ) throws -> CMSampleBuffer {
    var block: CMBlockBuffer?
    var status = CMBlockBufferCreateWithMemoryBlock(
      allocator: nil, memoryBlock: nil, blockLength: data.count, blockAllocator: nil,
      customBlockSource: nil, offsetToData: 0, dataLength: data.count,
      flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block)
    guard status == noErr, let buffer = block else { throw failure("Out of memory (\(status))") }
    status = CMBlockBufferReplaceDataBytes(
      with: data, blockBuffer: buffer, offsetIntoDestination: 0, dataLength: data.count)
    guard status == noErr else { throw failure("Could not copy sample (\(status))") }

    var timing = timing
    var sample: CMSampleBuffer?
    status = CMSampleBufferCreateReady(
      allocator: nil, dataBuffer: buffer, formatDescription: format, sampleCount: sizes.count,
      sampleTimingEntryCount: 1, sampleTimingArray: &timing,
      sampleSizeEntryCount: sizes.count, sampleSizeArray: sizes, sampleBufferOut: &sample)
    guard status == noErr, let result = sample else { throw failure("Could not create sample (\(status))") }
    return result
  }
}
