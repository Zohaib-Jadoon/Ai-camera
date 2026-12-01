import { Module, forwardRef } from '@nestjs/common';
import { CameraGroupsService } from './camera-groups.service';
import { CameraGroupsController } from './camera-groups.controller';
import { EventsModule } from '../events/events.module';

@Module({
  imports: [forwardRef(() => EventsModule)],
  controllers: [CameraGroupsController],
  providers: [CameraGroupsService],
  exports: [CameraGroupsService],
})
export class CameraGroupsModule {}
