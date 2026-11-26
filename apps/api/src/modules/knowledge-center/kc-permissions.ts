import { ForbiddenException } from '@nestjs/common';

/**
 * Berechtigungen fuer das Knowledge Center.
 *
 * Bewusst schlank (kein mehrstufiger Freigabe-Workflow):
 * - VIEW gated die Sichtbarkeit (Sidebar + Lesezugriff).
 * - Schreiben (Ordner/Produkte/Eintraege anlegen & bearbeiten, Status aktiv/archiviert)
 *   steht allen ausser viewer offen (assertCanWrite im kc-auth-context).
 * - EXPORT/IMPORT/MANAGE_BOTS/VIEW_AUDIT sind opt-in Feinrechte fuer Member.
 *
 * Owner + Admin haben Vollzugriff. Diese Keys werden auch im Frontend zur
 * Sidebar-Zugriffskontrolle genutzt (apps/web/src/lib/permissions.ts).
 */
export const KC_PERMISSIONS = {
  VIEW: 'knowledge-center',
  EDIT: 'knowledge-center.edit',
  EXPORT: 'knowledge-center.export',
  IMPORT: 'knowledge-center.import',
  MANAGE_BOTS: 'knowledge-center.manage-bots',
  VIEW_AUDIT: 'knowledge-center.view-audit',
} as const;

export type KcPermission = (typeof KC_PERMISSIONS)[keyof typeof KC_PERMISSIONS];

/**
 * Prueft ob eine Rolle + menuPermissions eine bestimmte Aktion darf.
 * Owner/Admin duerfen alles. Viewer darf nie schreiben. Member braucht den Key.
 */
export function hasKcPermission(
  role: string,
  menuPermissions: string[] | undefined,
  key: KcPermission,
): boolean {
  if (role === 'owner' || role === 'admin') return true;
  if (role === 'viewer') return false;
  return (menuPermissions ?? []).includes(key);
}

export function assertKcPermission(
  role: string,
  menuPermissions: string[] | undefined,
  key: KcPermission,
): void {
  if (!hasKcPermission(role, menuPermissions, key)) {
    throw new ForbiddenException(`Aktion nicht erlaubt (${key})`);
  }
}
