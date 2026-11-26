import { HttpException, HttpStatus } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';

export interface KcAuthContext {
  userId: string;
  orgId: string;
  role: string;
  name: string | null;
  email: string | null;
}

/** Hub-interner Zugang (Owner/Admin/Mitarbeiter) — identisch zum ds-/pa-Muster. */
export function extractAuthContext(
  authHeader: string | undefined,
  auth: AuthService,
): KcAuthContext {
  if (!authHeader) throw new HttpException('No token', HttpStatus.UNAUTHORIZED);
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    throw new HttpException('Invalid auth', HttpStatus.UNAUTHORIZED);
  }
  try {
    const payload = auth.validateToken(parts[1]);
    return {
      userId: payload.sub,
      orgId: payload.orgId,
      role: payload.role,
      name: payload.name ?? null,
      email: payload.email ?? null,
    };
  } catch {
    throw new HttpException('Invalid token', HttpStatus.UNAUTHORIZED);
  }
}

/** Nur-Lese-Rolle (viewer) darf nichts veraendern. Owner/Admin/Member duerfen schreiben. */
export function assertCanWrite(role: string) {
  if (role === 'viewer') {
    throw new HttpException(
      'Nur-Lese-Rolle darf keine Aenderungen vornehmen',
      HttpStatus.FORBIDDEN,
    );
  }
}

/** Sensible Aktionen (z. B. Bot-Zugaenge) nur fuer Owner/Admin. */
export function assertOwnerOrAdmin(role: string) {
  if (role !== 'owner' && role !== 'admin') {
    throw new HttpException('Nur Owner/Admin erlaubt', HttpStatus.FORBIDDEN);
  }
}
