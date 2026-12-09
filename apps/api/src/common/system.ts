/** Website sync acts as this (non-existent, non-login) user id in documents and the audit log. */
export const SYSTEM_ACTOR = '00000000-0000-7000-8000-000000000001';

/**
 * Maintenance mode: set while a backup is being restored. Every request except the health check and the backup
 * status is answered with 503, and the background jobs (sync, alert scanner, scheduled backups) skip their turn.
 */
export const maintenance = { active: false, since: null as Date | null };
