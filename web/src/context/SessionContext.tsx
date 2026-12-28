import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useMemo, useState } from "react";

export interface SessionInfo {
  authenticated: boolean;
  user?: { id: string; email: string; displayName: string; orgRole?: string };
}

const SessionContext = createContext<SessionInfo | null>(null);
const SetSessionNameContext = createContext<(name: string) => void>(() => {});

export function SessionProvider({
  session,
  children,
}: {
  session: SessionInfo | null;
  children: ReactNode;
}) {
  // A name saved since sign-in, which bootstrap's answer predates. Held with
  // its user, so it never names the next person to sign in.
  const [saved, setSaved] = useState<{ userId: string; name: string } | null>(null);
  const userId = session?.user?.id;
  const setName = useCallback(
    (name: string) => {
      if (userId) setSaved({ userId, name });
    },
    [userId],
  );
  const value = useMemo(
    () =>
      session?.user && saved?.userId === session.user.id
        ? { ...session, user: { ...session.user, displayName: saved.name } }
        : session,
    [session, saved],
  );
  return (
    <SetSessionNameContext.Provider value={setName}>
      <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
    </SetSessionNameContext.Provider>
  );
}

/** Shows a saved display name everywhere the session's name appears. */
export function useSetSessionName(): (name: string) => void {
  return useContext(SetSessionNameContext);
}

export function useSession(): SessionInfo | null {
  return useContext(SessionContext);
}
