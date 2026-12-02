import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { spawn } from 'child_process';
import { validateCameraUrl } from '../common/utils/camera-credentials';

@Injectable()
export class StreamingService {
  private readonly logger = new Logger(StreamingService.name);

  /**
   * Probe an RTSP URL with ffprobe to check reachability without starting
   * a full stream. Returns within ~6 s (hard timeout on the probe process).
   */
  testRtspConnection(
    rtspUrl: string,
  ): Promise<{ success: boolean; message: string }> {
    try {
      validateCameraUrl(rtspUrl);
    } catch (err) {
      return Promise.reject(
        err instanceof Error
          ? err
          : new BadRequestException('Invalid RTSP URL'),
      );
    }
    return new Promise((resolve) => {
      const probe = spawn(process.env.FFPROBE_PATH || 'ffprobe', [
        '-v',
        'error',
        '-rtsp_transport',
        'tcp',
        '-timeout',
        '5000000',
        '-i',
        rtspUrl,
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1',
      ]);

      probe.stderr?.resume();

      const timeout = setTimeout(() => {
        probe.kill();
        resolve({
          success: false,
          message: 'Connection timed out (> 5 s). Check URL and network.',
        });
      }, 6000);

      probe.on('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) {
          resolve({ success: true, message: 'RTSP stream is reachable.' });
        } else {
          resolve({
            success: false,
            message: `Stream probe failed (exit code ${code}).`,
          });
        }
      });

      probe.on('error', () => {
        clearTimeout(timeout);
        this.logger.warn(
          'Stream probe could not start; verify ffprobe installation.',
        );
        resolve({
          success: false,
          message: 'Stream verification unavailable: ffprobe could not start.',
        });
      });
    });
  }
}
