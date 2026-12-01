import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

export const ZONE_RULE_TYPES = [
  'intrusion',
  'loitering',
  'line_crossing',
  'perimeter',
] as const;

export type ZoneRuleType = (typeof ZONE_RULE_TYPES)[number];

@ValidatorConstraint({ name: 'isNormalizedPolygon', async: false })
export class IsNormalizedPolygonConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (!Array.isArray(value) || value.length < 3 || value.length > 100) {
      return false;
    }
    return value.every(
      (pt) =>
        Array.isArray(pt) &&
        pt.length === 2 &&
        typeof pt[0] === 'number' &&
        typeof pt[1] === 'number' &&
        Number.isFinite(pt[0]) &&
        Number.isFinite(pt[1]) &&
        pt[0] >= 0 &&
        pt[0] <= 1 &&
        pt[1] >= 0 &&
        pt[1] <= 1,
    );
  }

  defaultMessage(): string {
    return 'polygon_points must contain at least 3 [x, y] pairs normalized between 0 and 1';
  }
}

export class CreateZoneDto {
  @ApiProperty({ description: 'Camera ID this zone belongs to' })
  @IsUUID()
  camera_id: string;

  @ApiPropertyOptional({
    description: 'Human-readable zone name, e.g. "North Gate"',
  })
  @IsString()
  @IsOptional()
  @MaxLength(120)
  name?: string;

  /**
   * Polygon points — stored as a Prisma Json field.
   * The canvas editor sends normalised [[x,y],[x,y],...] pairs (0.0–1.0).
   */
  @ApiProperty({
    description:
      'Polygon points: array of [x, y] pairs normalised 0–1 from canvas editor',
    example: [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.9, 0.9],
      [0.1, 0.9],
    ],
  })
  @IsArray()
  @ArrayMinSize(3)
  @Validate(IsNormalizedPolygonConstraint)
  polygon_points: [number, number][];

  @ApiProperty({
    description: 'Rule type: intrusion | loitering | line_crossing | perimeter',
    enum: ZONE_RULE_TYPES,
  })
  @IsIn(ZONE_RULE_TYPES)
  rule_type: ZoneRuleType;
}
