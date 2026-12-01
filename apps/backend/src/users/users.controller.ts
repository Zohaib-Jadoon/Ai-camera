import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import * as crypto from 'crypto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { InviteUserDto } from './dto/invite-user.dto';
import { ToggleUserActiveDto, UpdateUserDto } from './dto/update-user.dto';
import { SafeUser, UsersService } from './users.service';

export interface AuthenticatedUserRequest {
  user: {
    sub: string;
    email: string;
    role: Role;
  };
}

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'List all users (ADMIN only)' })
  findAll(): Promise<SafeUser[]> {
    return this.usersService.findAll();
  }

  /**
   * ADMIN can invite a new user (pre-set role/name/email).
   * When password is omitted, a random secret is set; user resets via forgot-password.
   */
  @Post()
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Invite / create a user (ADMIN only)' })
  invite(@Body() dto: InviteUserDto): Promise<SafeUser> {
    const password = dto.password ?? crypto.randomBytes(32).toString('hex');
    return this.usersService.create({
      name: dto.name,
      email: dto.email,
      password,
      role: dto.role ?? Role.VIEWER,
    });
  }

  /**
   * A user may fetch their own profile.
   * Only ADMIN may fetch any other user's profile.
   */
  @Get(':id')
  @ApiOperation({ summary: 'Get user by ID (self or ADMIN)' })
  async findOne(
    @Param('id') id: string,
    @Req() req: AuthenticatedUserRequest,
  ): Promise<SafeUser> {
    const requestingUser = req.user;
    if (requestingUser.sub !== id && requestingUser.role !== Role.ADMIN) {
      throw new ForbiddenException('You may only access your own profile');
    }
    const user = await this.usersService.findById(id);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update user profile (self) or any user (ADMIN)' })
  update(
    @Param('id') id: string,
    @Req() req: AuthenticatedUserRequest,
    @Body() dto: UpdateUserDto,
  ): Promise<SafeUser> {
    const requestingUser = req.user;
    const isSelf = requestingUser.sub === id;
    const isAdmin = requestingUser.role === Role.ADMIN;

    if (!isSelf && !isAdmin) {
      throw new ForbiddenException('You may only edit your own profile');
    }

    if (!isAdmin && (dto.role !== undefined || dto.isActive !== undefined)) {
      throw new ForbiddenException(
        'Only administrators can change roles or account status',
      );
    }

    if (isSelf && dto.isActive === false) {
      throw new ForbiddenException('You cannot deactivate your own account');
    }

    return this.usersService.update(id, {
      ...(dto.name !== undefined ? { name: dto.name } : {}),
      ...(isAdmin && dto.role !== undefined ? { role: dto.role } : {}),
      ...(isAdmin && dto.isActive !== undefined
        ? { isActive: dto.isActive }
        : {}),
    });
  }

  @Patch(':id/activate')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Activate or deactivate a user (ADMIN only)' })
  toggleActive(
    @Param('id') id: string,
    @Req() req: AuthenticatedUserRequest,
    @Body() dto: ToggleUserActiveDto,
  ): Promise<SafeUser> {
    if (req.user.sub === id && dto.isActive === false) {
      throw new ForbiddenException('You cannot deactivate your own account');
    }
    return this.usersService.update(id, { isActive: dto.isActive });
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Delete user (ADMIN only)' })
  remove(
    @Param('id') id: string,
    @Req() req: AuthenticatedUserRequest,
  ): Promise<SafeUser> {
    if (req.user.sub === id) {
      throw new ForbiddenException('You cannot delete your own account');
    }
    return this.usersService.remove(id);
  }
}
