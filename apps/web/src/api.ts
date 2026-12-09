export interface ApiErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
  requestId?: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }

  /** Per-field validation messages from a 422 response. */
  get fields(): Record<string, string> {
    return (this.details?.fields as Record<string, string> | undefined) ?? {};
  }
}

function readCookie(name: string): string {
  const match = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}

/** Listeners notified when the server says the session is gone (expired / revoked). */
const unauthorizedListeners = new Set<() => void>();
export function onUnauthorized(fn: () => void) {
  unauthorizedListeners.add(fn);
  return () => {
    unauthorizedListeners.delete(fn);
  };
}

/** Cashier device bound to this browser (POS). Stored locally: it identifies the till, it is not business data. */
export const DEVICE_KEY = 'saadawy.deviceId';
export const boundDevice = () => localStorage.getItem(DEVICE_KEY);

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, extra?: Record<string, string>): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(extra ?? {}) };
  const device = boundDevice();
  if (device) headers['X-Device-Id'] = device;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-CSRF-Token'] = readCookie('csrf');
  const res = await fetch(`/api/v1${path}`, {
    method,
    credentials: 'include',
    signal,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as ApiErrorBody | null;
    const e = new ApiError(res.status, err?.error.code ?? 'HTTP_ERROR', err?.error.message ?? res.statusText, err?.error.details);
    if (res.status === 401 && !path.startsWith('/auth/login')) unauthorizedListeners.forEach((fn) => fn());
    throw e;
  }
  return (await res.json()) as T;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>('GET', path, undefined, signal),
  post: <T>(path: string, body?: unknown, headers?: Record<string, string>) => request<T>('POST', path, body ?? {}, undefined, headers),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  delete: <T>(path: string) => request<T>('DELETE', path),
};

/** Kept for existing callers. */
export const apiGet = api.get;

export interface HealthResponse {
  status: 'ok' | 'degraded';
  database: 'up' | 'down';
  migrations: number | null;
  version: string;
  timeZone: string;
  serverTime: string;
  uptimeSeconds: number;
}

export interface Me {
  user: { id: string; username: string; displayName: string; locale: string; mustChangePassword: boolean };
  isSuperAdmin: boolean;
  roles: { id: string; key: string; nameAr: string; nameEn: string }[];
  permissions: string[];
  branches: { id: string; code: string; nameAr: string; nameEn: string | null }[];
  csrfToken: string;
}

export interface UserRow {
  id: string;
  username: string;
  displayName: string;
  locale: string;
  status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
  mustChangePassword: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  roles: { id: string; key: string; nameAr: string; nameEn: string }[];
  branches: { id: string; code: string; nameAr: string }[];
  permissionOverrides: { key: string; granted: boolean }[];
  /** The employee this login belongs to (sales commission). */
  employee: { id: string; code: number; name: string; status: string } | null;
}

export interface RoleRow {
  id: string;
  key: string;
  nameAr: string;
  nameEn: string;
  isSystem: boolean;
  maxDiscountPercent: string | null;
  permissions: string[];
  userCount: number;
}

export interface PermissionRow {
  key: string;
  module: string;
  nameAr: string;
  nameEn: string;
}

export interface SessionRow {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current?: boolean;
}

export interface AuditRow {
  id: string;
  occurredAt: string;
  action: string;
  entityType: string;
  entityId: string | null;
  ip: string | null;
  before: unknown;
  after: unknown;
  reason: string | null;
  user: { id: string; displayName: string; username: string } | null;
}
