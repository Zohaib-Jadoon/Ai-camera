import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { RecordingService } from './recording.service';

const DEFAULT_RETENTION_DAYS = 7;

@Injectable()
export class RecordingScheduler {
  private readonly logger = new Logger(RecordingScheduler.name);

  constructor(
    private readonly recordingService: RecordingService,
    private readonly configService: ConfigService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purgeOldRecordings() {
    const rawRetention = this.configService.get<string | number>(
      'RECORDING_RETENTION_DAYS',
    );
    const parsed =
      rawRetention === undefined ||
      rawRetention === null ||
      String(rawRetention).trim() === ''
        ? DEFAULT_RETENTION_DAYS
        : Number(rawRetention);
    const retentionDays =
      Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650
        ? parsed
        : DEFAULT_RETENTION_DAYS;

    this.logger.log(
      `Starting daily recording purge (retention: ${retentionDays} days)`,
    );
    try {
      await this.recordingService.purgeOldClips(retentionDays);
      this.logger.log('Recording purge completed');
    } catch {
      this.logger.error('Recording purge failed');
    }
  }
}
