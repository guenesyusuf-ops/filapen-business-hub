import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';

export interface KcBotContext {
  botId: string;
  orgId: string;
  name: string;
  scopes: string[];
}

/**
 * Authentifizierung fuer externe KI-Assistenten (Grokbot/CS-Bot).
 * Eigene Tokens (Prefix "kcb_"), getrennt vom Hub-Login. Es wird nur der
 * SHA-256-Hash gespeichert — der Klartext-Token wird genau einmal bei der
 * Erstellung zurueckgegeben.
 */
@Injectable()
export class KcBotAuthService {
  constructor(private readonly prisma: PrismaService) {}

  /** Erzeugt einen neuen Token (Klartext nur hier verfuegbar). */
  generateToken(): { token: string; hash: string; prefix: string } {
    const token = `kcb_${randomBytes(24).toString('base64url')}`;
    return { token, hash: this.hash(token), prefix: token.slice(0, 12) };
  }

  hash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /** Verifiziert den Bearer-Token und liefert den Bot-Kontext. */
  async extractContext(authHeader: string | undefined): Promise<KcBotContext> {
    if (!authHeader) throw new UnauthorizedException('No token');
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') throw new UnauthorizedException('Invalid auth');
    const token = parts[1];
    if (!token.startsWith('kcb_')) throw new UnauthorizedException('Invalid bot token');

    const cred = await this.prisma.kcBotCredential.findFirst({ where: { tokenHash: this.hash(token) } });
    if (!cred || !cred.active || cred.revokedAt) throw new UnauthorizedException('Token ungültig oder widerrufen');
    if (cred.expiresAt && cred.expiresAt.getTime() < Date.now()) throw new UnauthorizedException('Token abgelaufen');

    // last_used_at best-effort aktualisieren
    this.prisma.kcBotCredential
      .update({ where: { id: cred.id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);

    return { botId: cred.id, orgId: cred.orgId, name: cred.name, scopes: cred.scopes };
  }

  assertScope(ctx: KcBotContext, scope: string) {
    if (!ctx.scopes.includes(scope)) {
      throw new ForbiddenException(`Bot-Zugang hat nicht das Recht: ${scope}`);
    }
  }
}
