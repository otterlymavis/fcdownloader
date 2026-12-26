/** Encrypted HLS (e.g. TVer) must download as a decrypted video, never as playlist.m3u8. */
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fcdl-hls-')) + '/';

// Back the Expo file-system mock with real files, and the native decryptor with node:crypto.
const fsMock = require('./mock-expo-file-system.js');
class RealFile {
  uri: string;
  constructor(...parts: string[]) { this.uri = path.join(...parts); }
  get exists() { return fs.existsSync(this.uri); }
  delete() { fs.rmSync(this.uri); }
  get size() { return fs.statSync(this.uri).size; }
  create() { fs.mkdirSync(path.dirname(this.uri), { recursive: true }); fs.writeFileSync(this.uri, ''); }
  async bytes() { return new Uint8Array(fs.readFileSync(this.uri)); }
  write(bytes: Uint8Array) { fs.appendFileSync(this.uri, bytes); }
}
Object.assign(fsMock, {
  File: RealFile,
  Paths: { document: root },
  documentDirectory: root,
  getInfoAsync: async (p: string) =>
    fs.existsSync(p) ? { exists: true, size: fs.statSync(p).size } : { exists: false },
  makeDirectoryAsync: async (p: string) => { fs.mkdirSync(p, { recursive: true }); },
  deleteAsync: async (p: string) => { fs.rmSync(p, { recursive: true, force: true }); },
  writeAsStringAsync: async (p: string, s: string) => { fs.writeFileSync(p, s); },
  readAsStringAsync: async (p: string) => fs.readFileSync(p, 'utf8'),
  readDirectoryAsync: async (p: string) => fs.readdirSync(p),
  createDownloadResumable: (url: string, dest: string, { headers }: any) => ({
    downloadAsync: async () => {
      const res = await fetch(url, { headers });
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      return { status: res.status };
    },
    pauseAsync: async () => {},
  }),
});
const { NativeModules } = require('./mock-rn.js');
NativeModules.RNCookieManagerAndroid = { get: async () => ({}), getAll: async () => ({}) };
let remuxFails = false;
NativeModules.MediaMuxerModule = {
  remuxTsToMp4: async (input: string, output: string) => {
    if (remuxFails) throw new Error('unsupported stream');
    fs.copyFileSync(input, output);
  },
  appendDecrypted: async (input: string, output: string, keyPath: string, ivHex: string) => {
    const d = createDecipheriv('aes-128-cbc', fs.readFileSync(keyPath), Buffer.from(ivHex, 'hex'));
    fs.appendFileSync(output, Buffer.concat([d.update(fs.readFileSync(input)), d.final()]));
  },
};

const { downloadHLS, parseMedia, removeDownloadPieces, segmentIvHex } = require('../src/lib/hlsDownloader');

const seqIv = (n: number) => { const b = Buffer.alloc(16); b.writeUInt32BE(n, 12); return b; };
const encrypt = (data: Buffer, key: Buffer, iv: Buffer) => {
  const c = createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(data), c.final()]);
};

async function main() {
  const plain = Array.from({ length: 5 }, (_, i) => Buffer.concat([Buffer.from([0x47]), randomBytes(1000 + i)]));
  const [k1, k2, iv2] = [randomBytes(16), randomBytes(16), randomBytes(16)];
  const media = (body: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:7\n${body}\n#EXT-X-ENDLIST\n`;
  const files: Record<string, string | Buffer> = {
    '/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nmissing.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900\nmedia.m3u8\n',
    // key 1 with sequence-number IVs → clear (ad) segment → key 2 with explicit IV
    '/media.m3u8': media([
      '#EXT-X-KEY:METHOD=AES-128,URI="k1"', '#EXTINF:6,', 's0.ts', '#EXTINF:6,', 's1.ts',
      '#EXT-X-KEY:METHOD=NONE', '#EXTINF:6,', 's2.ts',
      `#EXT-X-KEY:METHOD=AES-128,URI="k2",IV=0x${iv2.toString('hex')}`, '#EXTINF:6,', 's3.ts', '#EXTINF:6,', 's4.ts',
    ].join('\n')),
    '/sample.m3u8': media('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k1"\n#EXTINF:6,\ns0.ts'),
    '/k1': k1, '/k2': k2,
    '/s0.ts': encrypt(plain[0], k1, seqIv(7)), '/s1.ts': encrypt(plain[1], k1, seqIv(8)),
    '/s2.ts': plain[2],
    '/s3.ts': encrypt(plain[3], k2, iv2), '/s4.ts': encrypt(plain[4], k2, iv2),
  };
  const server = http.createServer((req, res) => {
    const body = files[req.url ?? ''];
    res.writeHead(body ? 200 : 404).end(body);
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const item = (name: string) => ({ url: `${base}/${name}`, pageUrl: 'https://tver.jp/episodes/ep1', httpHeaders: { Referer: 'https://tver.jp/' } });

  try {
    const out: string = await downloadHLS(item('master.m3u8'), 'enc');
    assert.equal(path.basename(out), 'video.mp4');
    assert.ok(!fs.existsSync(path.join(path.dirname(out), 'video.ts')), 'intermediate .ts must be removed');
    assert.ok(fs.readFileSync(out).equals(Buffer.concat(plain)), 'output must be the decrypted segments in order');

    const dir = path.dirname(out);
    assert.ok(fs.readdirSync(dir).length > 1, 'pieces stay until the download is marked complete');
    await removeDownloadPieces(out);
    assert.deepEqual(fs.readdirSync(dir), ['video.mp4'], 'only the finished video may remain');
    assert.ok(fs.readFileSync(out).equals(Buffer.concat(plain)), 'cleanup must not touch the video');

    remuxFails = true;
    const kept: string = await downloadHLS(item('master.m3u8'), 'fallback');
    assert.equal(path.basename(kept), 'video.ts', 'a failed remux must keep the playable .ts');
    assert.ok(fs.readFileSync(kept).equals(Buffer.concat(plain)));
    remuxFails = false;

    const folder = (name: string, files: string[]) => {
      const d = path.join(root, 'downloads', name);
      fs.mkdirSync(d, { recursive: true });
      for (const f of files) fs.writeFileSync(path.join(d, f), 'x');
      return d;
    };
    const dash = folder('dash', ['video_track.mp4', 'video_track_init.mp4', 'video_track_seg000000.m4s', 'cover.jpg']);
    await removeDownloadPieces(`${dash}/video_track.mp4`);
    assert.deepEqual(fs.readdirSync(dash).sort(), ['cover.jpg', 'video_track.mp4']);
    // The segments are the only copy of the video in both of these.
    const legacy = folder('legacy', ['playlist.m3u8', 'enc.key', 'seg000000.ts', 'seg000000.ts.done']);
    await removeDownloadPieces(`${legacy}/playlist.m3u8`);
    assert.equal(fs.readdirSync(legacy).length, 4, 'an old playlist download must keep its segments');
    await removeDownloadPieces(`${legacy}/video.mp4`);
    assert.equal(fs.readdirSync(legacy).length, 4, 'nothing may be removed without a finished video');

    const parse = (segment: string) => parseMedia(`#EXTM3U\n#EXTINF:6,\n${segment}`, base).isFmp4;
    assert.equal(parse('video.mp4/seg-1.ts'), false);
    assert.equal(parse('seg-1.m4s?token=x'), true);

    await assert.rejects(downloadHLS(item('sample.m3u8'), 'sample'), /Unsupported HLS encryption: SAMPLE-AES/);
    assert.equal(segmentIvHex({ method: 'AES-128', uri: '', iv: '0XAB' }, 3), 'ab'.toUpperCase().padStart(32, '0'));
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('encrypted HLS tests passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
