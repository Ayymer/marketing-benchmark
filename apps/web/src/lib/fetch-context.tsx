import * as React from "react";

const AppFetchContext = React.createContext<
  typeof globalThis.fetch | undefined
>(undefined);

export function AppFetchProvider({
  fetch,
  children,
}: {
  fetch?: typeof globalThis.fetch;
  children: React.ReactNode;
}) {
  return (
    <AppFetchContext.Provider value={fetch}>
      {children}
    </AppFetchContext.Provider>
  );
}

export function useAppFetch(
  override?: typeof globalThis.fetch,
): typeof globalThis.fetch | undefined {
  const ctxFetch = React.useContext(AppFetchContext);
  return override ?? ctxFetch;
}
