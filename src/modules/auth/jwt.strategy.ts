import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { SessionsService, TokenClaims } from '../sessions/sessions.service';

/** The value from `.env.example`: anyone could sign a token with it. */
const EXAMPLE_SECRET = 'change-me-access-secret';

function accessSecret(config: ConfigService): string {
  const secret = config.getOrThrow<string>('JWT_ACCESS_SECRET');
  if (secret === EXAMPLE_SECRET) {
    throw new Error(
      'Замените JWT_ACCESS_SECRET в файле .env: сейчас там значение из примера',
    );
  }
  return secret;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService,
    private readonly sessions: SessionsService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: accessSecret(config),
    });
  }

  /** The token proves who this is; what they may do comes from the database. */
  async validate(claims: TokenClaims): Promise<JwtPayload> {
    const user = await this.sessions.identify(claims);
    if (!user) throw new UnauthorizedException('Войдите снова');
    return user;
  }
}
