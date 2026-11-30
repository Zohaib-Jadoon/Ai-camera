import { Module } from '@nestjs/common';
import { PeopleOperationsService } from './people-operations.service';
import { PeopleOperationsController } from './people-operations.controller';

@Module({
  providers: [PeopleOperationsService],
  controllers: [PeopleOperationsController],
  exports: [PeopleOperationsService],
})
export class PeopleOperationsModule {}
