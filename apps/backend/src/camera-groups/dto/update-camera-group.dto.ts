import { PartialType } from '@nestjs/swagger';
import { CreateCameraGroupDto } from './create-camera-group.dto';

export class UpdateCameraGroupDto extends PartialType(CreateCameraGroupDto) {}
