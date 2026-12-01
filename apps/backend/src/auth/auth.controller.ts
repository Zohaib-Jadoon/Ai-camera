import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { AuthLoginResponse, AuthService } from './auth.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { LogoutDto } from './dto/logout.dto';
import { OAuthExchangeDto } from './dto/oauth-exchange.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { Public } from './public.decorator';

interface AuthenticatedRequest {
  user: {
    sub: string;
    email: string;
    role: string;
  };
}

interface OAuthCallbackRequest {
  user: AuthLoginResponse;
}

/**
 * Auth endpoints apply stricter per-route throttling than the global 100/60s limit.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
  ) {}

  @Get('google')
  @Public()
  @UseGuards(AuthGuard('google'))
  @ApiOperation({ summary: 'Redirect to Google OAuth consent screen' })
  googleAuth() {
    // Passport handles the redirect
  }

  @Get('google/callback')
  @Public()
  @UseGuards(AuthGuard('google'))
  @ApiOperation({
    summary: 'Google OAuth callback — redirects to web app with one-time code',
  })
  async googleCallback(@Req() req: OAuthCallbackRequest, @Res() res: Response) {
    const authResult = req.user;
    const webUrl = this.configService.get<string>(
      'WEB_URL',
      'http://localhost:3000',
    );
    const code = await this.authService.issueOAuthCode(authResult);
    const params = new URLSearchParams({ code });
    return res.redirect(`${webUrl}/auth/callback?${params.toString()}`);
  }

  @Post('oauth/exchange')
  @Public()
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Exchange a single-use OAuth code for session tokens',
  })
  exchangeOAuthCode(@Body() dto: OAuthExchangeDto): Promise<AuthLoginResponse> {
    return this.authService.exchangeOAuthCode(dto.code);
  }

  @Post('login')
  @Public()
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Login with email and password (5 req/min per IP)' })
  async login(@Body() req: LoginDto): Promise<AuthLoginResponse> {
    const user = await this.authService.validateUser(req.email, req.password);
    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return this.authService.login(user);
  }

  @Post('register')
  @Public()
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @ApiOperation({ summary: 'Register a new user account (5 req/min per IP)' })
  register(@Body() req: RegisterDto): Promise<AuthLoginResponse> {
    return this.authService.register(req);
  }

  @Post('refresh')
  @Public()
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  @ApiOperation({
    summary: 'Refresh access token using refresh token (10 req/min per IP)',
  })
  refresh(@Body() req: RefreshTokenDto): Promise<AuthLoginResponse> {
    return this.authService.refreshTokens(req.refresh_token);
  }

  @Post('forgot-password')
  @Public()
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request a password reset email' })
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Post('reset-password')
  @Public()
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password using token from email' })
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.token, dto.password);
  }

  @Post('logout')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Logout and invalidate refresh tokens' })
  logout(@Req() req: AuthenticatedRequest, @Body() dto?: LogoutDto) {
    return this.authService.logout(req.user.sub, dto?.refresh_token);
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current authenticated user' })
  getMe(@Req() req: AuthenticatedRequest) {
    return req.user;
  }
}
