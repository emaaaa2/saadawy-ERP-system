import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, ApiError, onUnauthorized, type Me } from '@/api';

interface AuthApi {
  me: Me | null;
  loading: boolean;
  /** UI hint only — the server enforces every permission. */
  can: (...permissions: string[]) => boolean;
  setMe: (me: Me | null) => void;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthApi | null>(null);
export const ME_KEY = ['auth', 'me'];

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const { t } = useTranslation();

  const meQuery = useQuery({
    queryKey: ME_KEY,
    queryFn: async ({ signal }) => {
      try {
        return await api.get<Me>('/auth/me', signal);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
    retry: false,
  });

  const setMe = useCallback((me: Me | null) => qc.setQueryData(ME_KEY, me), [qc]);

  /**
   * Drops the signed-in state. The "me" query is set to null rather than removed: removing it would detach
   * the mounted observer and leave the UI showing the previous user. Every other cached query is discarded
   * so no data of the previous user survives.
   */
  const signOutLocally = useCallback(() => {
    qc.setQueryData(ME_KEY, null);
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== ME_KEY[0] || q.queryKey[1] !== ME_KEY[1] });
  }, [qc]);

  // Session revoked or expired elsewhere → back to the login screen.
  useEffect(
    () =>
      onUnauthorized(() => {
        if (qc.getQueryData(ME_KEY)) {
          toast.warning(t('auth.sessionEnded'));
          signOutLocally();
        }
      }),
    [qc, t, signOutLocally],
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      signOutLocally();
    }
  }, [signOutLocally]);

  const value = useMemo<AuthApi>(() => {
    const me = meQuery.data ?? null;
    const set = new Set(me?.permissions ?? []);
    return {
      me,
      loading: meQuery.isPending,
      can: (...permissions) => permissions.every((p) => set.has(p)),
      setMe,
      logout,
    };
  }, [meQuery.data, meQuery.isPending, setMe, logout]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}

/** Shows server errors as toasts; returns field errors for forms. */
export function errorToast(e: unknown, fallback: string) {
  if (e instanceof ApiError) {
    toast.error(e.message || fallback);
    return e.fields;
  }
  toast.error(fallback);
  return {};
}
