import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy, VerifyCallback } from 'passport-google-oauth20';
import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';

export interface GoogleOAuthProfile {
  id?: string;
  displayName?: string;
  emails?: Array<{ value?: string; verified?: boolean }>;
  photos?: Array<{ value?: string }>;
  _json?: {
    email?: string;
    email_verified?: boolean;
  };
}

@Injectable()
export class GoogleStrategy extends PassportStrategy(Strategy, 'google') {
  private static readonly log = new Logger('GoogleStrategy');

  constructor(
    config: ConfigService,
    private readonly authService: AuthService,
  ) {
    const clientID = config.get<string>('GOOGLE_CLIENT_ID') || 'DISABLED';
    const clientSecret =
      config.get<string>('GOOGLE_CLIENT_SECRET') || 'DISABLED';
    const callbackURL = config.get<string>(
      'GOOGLE_CALLBACK_URL',
      'http://localhost:3001/api/auth/google/callback',
    );

    // passport-google-oauth20 throws if clientID is empty-string; sentinel keeps
    // strategy registered without crashing when Google OAuth is unconfigured.
    super({ clientID, clientSecret, callbackURL, scope: ['email', 'profile'] });

    if (clientID === 'DISABLED') {
      GoogleStrategy.log.warn(
        'GOOGLE_CLIENT_ID not set — Google OAuth is disabled. ' +
          'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env to enable it.',
      );
    }
  }

  async validate(
    _accessToken: string,
    _refreshToken: string,
    profile: GoogleOAuthProfile,
    done: VerifyCallback,
  ): Promise<void> {
    const email = profile?.emails?.[0]?.value ?? profile?._json?.email;
    const avatarUrl = profile?.photos?.[0]?.value;
    const jsonVerified = profile?._json?.email_verified;
    const listVerified = profile?.emails?.[0]?.verified;

    if (!profile?.id || typeof email !== 'string' || !email.trim()) {
      done(
        new UnauthorizedException('Google account did not provide an email'),
        false,
      );
      return;
    }

    // Require verified email; reject explicitly when email_verified === false
    // or when _json metadata is present without email_verified === true.
    const isVerified =
      jsonVerified === true ||
      (jsonVerified !== false &&
        listVerified !== false &&
        (profile._json === undefined || listVerified === true));

    if (!isVerified) {
      done(
        new UnauthorizedException('Google account email must be verified'),
        false,
      );
      return;
    }

    try {
      const authResult = await this.authService.loginWithGoogle({
        googleId: profile.id,
        name: profile.displayName?.trim() || email.trim(),
        email,
        avatar_url: avatarUrl,
        emailVerified: true,
      });
      done(null, authResult);
    } catch (err) {
      done(err as Error, false);
    }
  }
}
