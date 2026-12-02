import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ffmpeg from 'fluent-ffmpeg';
import { path as ffmpegPath } from '@ffmpeg-installer/ffmpeg';
import { recordingPrivacy } from './privacy-policy';

describe('RecordingService bundled FFmpeg privacy encoding', () => {
  it('encodes an MP4 clip using @ffmpeg-installer/ffmpeg with drawbox privacy masks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'madad-ffmpeg-'));
    const outFile = path.join(tmpDir, 'masked.mp4');
    try {
      const policy = recordingPrivacy([
        { x: 0.1, y: 0.1, width: 0.25, height: 0.25 },
      ]);
      await new Promise<void>((resolve, reject) => {
        ffmpeg('testsrc=size=160x120:rate=5:duration=1')
          .setFfmpegPath(ffmpegPath)
          .inputFormat('lavfi')
          .outputOptions([
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-movflags',
            '+faststart',
          ])
          .videoFilters(policy.filters)
          .output(outFile)
          .on('end', () => resolve())
          .on('error', (err) => reject(err))
          .run();
      });

      const buf = fs.readFileSync(outFile);
      expect(buf.length).toBeGreaterThan(1024);
      expect(buf.subarray(4, 8).toString('ascii')).toBe('ftyp');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15000);
});
