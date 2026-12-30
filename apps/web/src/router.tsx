import { PERCA_PRODUCT_NAME, PERCHE_PERSONA_NAME } from "@perca/core/shared";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";

function RootLayout() {
  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-900">
      <header className="border-b border-neutral-200 bg-white px-6 py-4">
        <div className="mx-auto flex max-w-5xl items-center justify-between">
          <span className="text-base font-semibold tracking-tight">
            {PERCA_PRODUCT_NAME}
          </span>
          <span className="text-xs text-neutral-500">
            Agent: {PERCHE_PERSONA_NAME}
          </span>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-6 py-10">
        <Outlet />
      </main>
    </div>
  );
}

function HomePage() {
  return (
    <section className="rounded-xl border border-neutral-200 bg-white p-8 shadow-xs">
      <p className="text-xs font-medium uppercase tracking-wider text-neutral-500">
        v2 Workspace Shell
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">
        {PERCA_PRODUCT_NAME} Web Shell
      </h1>
      <p className="mt-3 max-w-xl text-sm text-neutral-600">
        Vite 6 + React 19 + Tailwind v4 + TanStack Router &amp; Query scaffold
        ready for M5a/M5b UI migration.
      </p>
    </section>
  );
}

const rootRoute = createRootRoute({
  component: RootLayout,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: HomePage,
});

const routeTree = rootRoute.addChildren([indexRoute]);

export const router = createRouter({
  routeTree,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
