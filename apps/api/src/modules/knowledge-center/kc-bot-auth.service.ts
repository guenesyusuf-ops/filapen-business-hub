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

  /** Fehler best-effort auf dem Credential vermerken (kein Token, keine Secrets). */
  private recordError(credId: string, message: string) {
    this.prisma.kcBotCredential
      .update({ where: { id: credId }, data: { lastError: message.slice(0, 500), lastErrorAt: new Date() } })
      .catch(() => undefined);
  }

  /** Verifiziert den Bearer-Token und liefert den Bot-Kontext. */
  async extractContext(authHeader: string | undefined): Promise<KcBotContext> {
    if (!authHeader) throw new UnauthorizedException('Kein Token übergeben (Header: Authorization: Bearer kcb_…)');
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') throw new UnauthorizedException('Ungültiger Authorization-Header');
    const token = parts[1];
    // Niemals den Token selbst loggen oder in Fehlermeldungen aufnehmen.
    if (!token.startsWith('kcb_')) throw new UnauthorizedException('Ungültiger Bot-Token');

    const cred = await this.prisma.kcBotCredential.findFirst({ where: { tokenHash: this.hash(token) } });
    if (!cred) throw new UnauthorizedException('Token ungültig');
    if (!cred.active || cred.revokedAt) {
      this.recordError(cred.id, 'Zugriff mit widerrufenem Token abgelehnt');
      throw new UnauthorizedException('Token widerrufen');
    }
    if (cred.expiresAt && cred.expiresAt.getTime() < Date.now()) {
      this.recordError(cred.id, 'Zugriff mit abgelaufenem Token abgelehnt');
      throw new UnauthorizedException('Token abgelaufen');
    }

    // Zugriff zählen + last_used_at aktualisieren (best-effort, blockiert die Anfrage nicht).
    this.prisma.kcBotCredential
      .update({ where: { id: cred.id }, data: { lastUsedAt: new Date(), requestCount: { increment: 1 } } })
      .catch(() => undefined);

    return { botId: cred.id, orgId: cred.orgId, name: cred.name, scopes: cred.scopes };
  }

  assertScope(ctx: KcBotContext, scope: string) {
    if (!ctx.scopes.includes(scope)) {
      this.recordError(ctx.botId, `Fehlendes Recht: ${scope}`);
      throw new ForbiddenException(`Bot-Zugang hat nicht das Recht: ${scope}`);
    }
  }
}
