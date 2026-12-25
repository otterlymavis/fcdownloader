package com.mabisuuu.fcdownloader

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer

/** Lossless MPEG-TS → MP4 remux using the platform extractor and muxer. */
object TsRemuxer {
    private const val PACKET_SIZE = 188
    private const val DEFAULT_BUFFER_SIZE = 4 * 1024 * 1024

    fun remux(input: String, output: String) {
        File(output).delete()  // MediaMuxer fails if the output file exists
        renumberPackets(input)
        val extractor = MediaExtractor()
        var muxer: MediaMuxer? = null
        try {
            extractor.setDataSource(input)
            val out = MediaMuxer(output, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            muxer = out

            // First video track + first audio track; ignore timed metadata.
            val trackMap = HashMap<Int, Int>()
            var audioSource = -1
            var lastAudioTime = -1L
            var bufferSize = DEFAULT_BUFFER_SIZE
            for (kind in listOf("video/", "audio/")) {
                val source = (0 until extractor.trackCount).firstOrNull {
                    extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith(kind) == true
                }
                if (source == null) {
                    require(kind != "video/") { "No video track in stream" }
                    continue
                }
                val format = extractor.getTrackFormat(source)
                if (format.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
                    bufferSize = maxOf(bufferSize, format.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE))
                }
                if (kind == "audio/") {
                    require(format.getString(MediaFormat.KEY_MIME) == MediaFormat.MIMETYPE_AUDIO_AAC) {
                        "Unsupported audio codec"
                    }
                    audioSource = source
                    format.setInteger(MediaFormat.KEY_IS_ADTS, 0)
                }
                trackMap[source] = out.addTrack(format)
                extractor.selectTrack(source)
            }

            out.start()
            val buffer = ByteBuffer.allocate(bufferSize)
            val info = MediaCodec.BufferInfo()
            while (true) {
                val size = extractor.readSampleData(buffer, 0)
                if (size < 0) break
                val source = extractor.sampleTrackIndex
                val track = trackMap.getValue(source)
                if (source == audioSource) {
                    // The TS extractor keeps ADTS headers and may return several
                    // frames at once; mp4 needs bare frames, one per sample.
                    forEachAacFrame(buffer, size) { offset, length, delayUs ->
                        lastAudioTime = maxOf(extractor.sampleTime + delayUs, lastAudioTime + 1)
                        info.set(offset, length, lastAudioTime, MediaCodec.BUFFER_FLAG_KEY_FRAME)
                        out.writeSampleData(track, buffer, info)
                    }
                    extractor.advance()
                    continue
                }
                val flags = if (extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0)
                    MediaCodec.BUFFER_FLAG_KEY_FRAME else 0
                info.set(0, size, extractor.sampleTime, flags)
                out.writeSampleData(track, buffer, info)
                extractor.advance()
            }
            out.stop()
        } catch (e: Exception) {
            File(output).delete()
            throw e
        } finally {
            try { muxer?.release() } catch (_: Exception) {}
            extractor.release()
        }
    }

    /**
     * Joined HLS segments each restart their continuity counters. MediaExtractor
     * reads that as packet loss and drops the frames around every join, so make
     * the counters run on across the whole file (in place).
     */
    private fun renumberPackets(path: String) {
        val counters = IntArray(0x2000) { -1 }
        val chunk = ByteArray(PACKET_SIZE * 8192)
        RandomAccessFile(path, "rw").use { file ->
            var offset = 0L
            while (offset + PACKET_SIZE <= file.length()) {
                val size = minOf(chunk.size.toLong(), file.length() - offset).toInt() / PACKET_SIZE * PACKET_SIZE
                file.seek(offset)
                file.readFully(chunk, 0, size)
                for (i in 0 until size step PACKET_SIZE) {
                    if (chunk[i] != 0x47.toByte()) return  // not aligned; leave the rest alone
                    val pid = (chunk[i + 1].toInt() and 0x1F shl 8) or (chunk[i + 2].toInt() and 0xFF)
                    val flags = chunk[i + 3].toInt()
                    // The counter only advances on packets that carry a payload.
                    if (flags and 0x10 != 0) {
                        counters[pid] =
                            if (counters[pid] < 0) flags and 0x0F else counters[pid] + 1 and 0x0F
                    }
                    if (counters[pid] >= 0) {
                        chunk[i + 3] = (flags and 0xF0 or counters[pid]).toByte()
                    }
                }
                file.seek(offset)
                file.write(chunk, 0, size)
                offset += size
            }
        }
    }

    private val SAMPLE_RATES = intArrayOf(
        96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
    )

    /** Calls `write(offset, length, delayUs)` for each frame, without its ADTS header. */
    private fun forEachAacFrame(buffer: ByteBuffer, size: Int, write: (Int, Int, Long) -> Unit) {
        fun byte(i: Int) = buffer.get(i).toInt() and 0xFF
        var position = 0
        var frames = 0
        while (position + 7 <= size && byte(position) == 0xFF && byte(position + 1) and 0xF6 == 0xF0) {
            val header = if (byte(position + 1) and 1 == 0) 9 else 7
            val length = (byte(position + 3) and 0x03 shl 11) or
                (byte(position + 4) shl 3) or (byte(position + 5) shr 5)
            val rate = SAMPLE_RATES.getOrNull(byte(position + 2) shr 2 and 0x0F)
            require(rate != null && length > header && position + length <= size) { "Corrupt AAC frame" }
            write(position + header, length - header, frames * 1024L * 1_000_000 / rate)
            position += length
            frames++
        }
        if (frames == 0) write(0, size, 0)  // already bare AAC
    }
}
