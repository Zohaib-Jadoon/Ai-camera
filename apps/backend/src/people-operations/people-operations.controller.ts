import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsString,
  MaxLength,
  Min,
  MinLength,
  Matches,
  IsOptional,
  IsUUID,
} from 'class-validator';
import { Role } from '@prisma/client';
import { Roles } from '../auth/roles.decorator';
import { PeopleOperationsService } from './people-operations.service';

class AttendanceQuery {
  @IsDateString() @Matches(/^\d{4}-\d{2}-\d{2}$/) day: string;
  @IsIn(['DAILY', 'SHIFT']) mode: string;
}
class RoomQuery {
  @IsOptional() @IsUUID() person_id?: string;
}
class ReviewDto {
  @IsInt() @Min(1) revision: number;
  @IsIn(['CONFIRMED', 'DISMISSED']) status: string;
  @IsString() @MinLength(1) @MaxLength(1000) note: string;
}
@Controller('people-operations')
@Roles(Role.ADMIN, Role.SECURITY_OPERATOR)
export class PeopleOperationsController {
  constructor(private readonly service: PeopleOperationsService) {}
  @Get('attendance') attendance(@Query() query: AttendanceQuery) {
    return this.service.listAttendance(query.day, query.mode);
  }
  @Patch('attendance/:id/review') review(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReviewDto,
    @Req() req: Request,
  ) {
    const rawUser: unknown = req.user;
    const reviewerId =
      rawUser &&
      typeof rawUser === 'object' &&
      'sub' in rawUser &&
      typeof rawUser.sub === 'string'
        ? rawUser.sub
        : '';
    return this.service.review(
      id,
      body.revision,
      body.status,
      body.note,
      reviewerId,
    );
  }
  @Get('counts') counts() {
    return this.service.counts();
  }
  @Get('journeys') journeys() {
    return this.service.journeys();
  }
  @Get('room-movements') roomMovements(@Query() query: RoomQuery) {
    return this.service.roomMovements(query.person_id);
  }
}
