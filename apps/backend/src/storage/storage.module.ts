import { Module } from '@nestjs/common';
import { StorageController } from './storage.controller';
import { StorageService } from './storage.service';
import { S3Service } from './s3.service';
import { SnapshotAuthGuard } from './snapshot-auth.guard';

@Module({
  controllers: [StorageController],
  providers: [StorageService, S3Service, SnapshotAuthGuard],
  exports: [StorageService, S3Service],
})
export class StorageModule {}
