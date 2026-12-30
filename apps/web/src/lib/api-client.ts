import type { AppType } from "@perca/api/app";
import type { ApiErrorBody } from "@perca/core/shared";
import { hc } from "hono/client";

export const WORKSPACE_ID_HEADER = "X-Workspace-Id";

export type WorkspaceIdProvider = () => string | null | undefined;

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}

export interface BrowserApiFetchOptions {
  /**
   * When `true`, `workspaceOverride` is authoritative (including `null` for
   * bootstrap calls that must NOT send `X-Workspace-Id`). Any conflicting raw
   * `X-Workspace-Id` header is rejected with `ApiError(400, "CONFLICTING_WORKSPACE_HEADER")`.
   */
  hasWorkspaceOverride?: boolean;
  workspaceOverride?: string | null;
}

let activeWorkspaceIdState: string | null = null;

export function setActiveWorkspaceId(workspaceId: string | null): void {
  const trimmed = workspaceId?.trim() ?? "";
  activeWorkspaceIdState = trimmed.length > 0 ? trimmed : null;
}

export function getActiveWorkspaceId(): string | null {
  return activeWorkspaceIdState;
}

const HONO_HTTP_METHODS = new Set<string | symbol>([
  "$get",
  "$post",
  "$put",
  "$patch",
  "$delete",
  "$head",
  "$options",
]);

/**
 * Constructs a browser-safe `fetch` wrapper that:
 * 1. Always sends `credentials: "include"` for Better Auth HttpOnly cookies.
 * 2. Enforces authoritative workspace scoping via `X-Workspace-Id`, rejecting
 *    conflicting raw `X-Workspace-Id` headers with `ApiError(400, "CONFLICTING_WORKSPACE_HEADER")`.
 * 3. NEVER transmits an `Authorization` header (preventing `400 AMBIGUOUS_AUTH`
 *    when paired with a session cookie).
 */
export function createBrowserApiFetch(
  getWorkspaceId?: WorkspaceIdProvider,
  baseFetch?: typeof globalThis.fetch,
  options: BrowserApiFetchOptions = {},
): typeof globalThis.fetch {
  const resolvedFetch =
    baseFetch ??
    ((input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.fetch(input, init));

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(
      input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }

    // Security invariant: browser SPA authenticates strictly via Better Auth
    // cookies and must never forward Bearer/Authorization headers.
    headers.delete("authorization");

    const rawHeaderWorkspace = headers.get(WORKSPACE_ID_HEADER)?.trim() ?? "";
    headers.delete(WORKSPACE_ID_HEADER);

    if (options.hasWorkspaceOverride) {
      const authoritativeWorkspace = options.workspaceOverride?.trim() || null;
      if (rawHeaderWorkspace && rawHeaderWorkspace !== authoritativeWorkspace) {
        throw new ApiError(
          400,
          "CONFLICTING_WORKSPACE_HEADER",
          authoritativeWorkspace
            ? `Conflicting X-Workspace-Id header "${rawHeaderWorkspace}" does not match explicit workspaceId "${authoritativeWorkspace}".`
            : `Conflicting X-Workspace-Id header "${rawHeaderWorkspace}" cannot be sent when workspaceId is explicitly null.`,
        );
      }
      if (authoritativeWorkspace) {
        headers.set(WORKSPACE_ID_HEADER, authoritativeWorkspace);
      }
    } else {
      const activeWorkspace = getWorkspaceId?.()?.trim() || null;
      if (
        activeWorkspace &&
        rawHeaderWorkspace &&
        rawHeaderWorkspace !== activeWorkspace
      ) {
        throw new ApiError(
          400,
          "CONFLICTING_WORKSPACE_HEADER",
          `Conflicting X-Workspace-Id header "${rawHeaderWorkspace}" does not match active workspace "${activeWorkspace}".`,
        );
      }
      const effectiveWorkspace =
        activeWorkspace ?? (rawHeaderWorkspace || null);
      if (effectiveWorkspace) {
        headers.set(WORKSPACE_ID_HEADER, effectiveWorkspace);
      }
    }

    return resolvedFetch(input, {
      ...init,
      headers,
      credentials: "include",
    });
  };
}

/**
 * Recursively guards Hono's `hc` proxy so:
 * 1. The active workspace is snapshotted SYNCHRONOUSLY at RPC invocation time
 *    (before Hono awaits any async `headers` callback), so a mid-flight
 *    workspace switch can never redirect an in-flight mutation to another tenant.
 * 2. Per-request `options.fetch` overrides (including `{ fetch: customFetch }`
 *    or `{ fetch: undefined }`) are always wrapped through `createBrowserApiFetch`
 *    so `credentials: "include"`, authoritative `X-Workspace-Id`, and zero
 *    `Authorization` header invariants can never be bypassed.
 */
function guardHonoClient<T extends object>(
  target: T,
  getWorkspaceId: WorkspaceIdProvider,
  baseFetch?: typeof globalThis.fetch,
  propName?: string | symbol,
): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      // Never make the client proxy look like a thenable.
      if (prop === "then") {
        return undefined;
      }
      const value = Reflect.get(obj, prop, receiver);
      if (
        (typeof value === "object" && value !== null) ||
        typeof value === "function"
      ) {
        return guardHonoClient(
          value as object,
          getWorkspaceId,
          baseFetch,
          prop,
        );
      }
      return value;
    },
    apply(fn, thisArg, argArray) {
      if (propName !== undefined && HONO_HTTP_METHODS.has(propName)) {
        // Capture workspace snapshot synchronously BEFORE Hono awaits async headers().
        const snapshotWorkspace = getWorkspaceId()?.trim() || null;
        const rawReqOpts =
          argArray.length >= 2 &&
          argArray[1] !== null &&
          typeof argArray[1] === "object"
            ? (argArray[1] as Record<string, unknown>)
            : undefined;
        const resolvedBaseFetch =
          rawReqOpts && typeof rawReqOpts.fetch === "function"
            ? (rawReqOpts.fetch as typeof globalThis.fetch)
            : baseFetch;
        const invocationFetch = createBrowserApiFetch(
          () => snapshotWorkspace,
          resolvedBaseFetch,
        );

        const nextArgs =
          argArray.length >= 2
            ? [...argArray]
            : [argArray[0], {} as Record<string, unknown>];
        nextArgs[1] = {
          ...(rawReqOpts ?? {}),
          fetch: invocationFetch,
        };
        return Reflect.apply(
          fn as (...args: unknown[]) => unknown,
          thisArg,
          nextArgs,
        );
      }
      return Reflect.apply(
        fn as (...args: unknown[]) => unknown,
        thisArg,
        argArray,
      );
    },
  });
}

export function createApiClient(
  getWorkspaceId: WorkspaceIdProvider = getActiveWorkspaceId,
  options: ApiClientOptions = {},
) {
  const wrappedFetch = createBrowserApiFetch(getWorkspaceId, options.fetch);
  const rawClient = hc<AppType>(options.baseUrl ?? "/", {
    fetch: wrappedFetch,
  });
  return guardHonoClient(rawClient, getWorkspaceId, options.fetch);
}

export type PercaApiClient = ReturnType<typeof createApiClient>;

export const apiClient = createApiClient(getActiveWorkspaceId);

export async function parseApiResponse<T>(res: Response): Promise<T> {
  const contentType = res.headers.get("content-type") ?? "";
  const isJson = contentType.toLowerCase().includes("application/json");

  if (!res.ok) {
    let body: Partial<ApiErrorBody> & { message?: string } = {};
    if (isJson) {
      try {
        body = (await res.json()) as Partial<ApiErrorBody> & {
          message?: string;
        };
      } catch {
        body = {};
      }
    } else {
      try {
        const text = (await res.text()).trim();
        if (text) {
          body = { error: text };
        }
      } catch {
        body = {};
      }
    }

    const code =
      typeof body.code === "string" && body.code.trim().length > 0
        ? body.code
        : "HTTP_ERROR";
    const message =
      (typeof body.error === "string" && body.error.trim()) ||
      (typeof body.message === "string" && body.message.trim()) ||
      res.statusText ||
      `Request failed with status ${res.status}`;
    const details =
      body.details && typeof body.details === "object"
        ? body.details
        : undefined;

    throw new ApiError(res.status, code, message, details);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  if (isJson) {
    return (await res.json()) as T;
  }

  const rawText = await res.text();
  if (!rawText.trim()) {
    return undefined as T;
  }
  return JSON.parse(rawText) as T;
}

export interface ApiFetchJsonInit extends RequestInit {
  /**
   * Optional authoritative workspace override for this request.
   * Pass `null` explicitly for bootstrap calls (e.g. `GET /api/session`) that
   * must omit `X-Workspace-Id` even when an active workspace is set globally.
   */
  workspaceId?: string | null;
  /** Optional provider (defaults to `getActiveWorkspaceId`). */
  getWorkspaceId?: WorkspaceIdProvider;
  /** Optional JSON body (serialized automatically unless `body` is provided). */
  json?: unknown;
  /** Optional custom fetch implementation (useful for tests). */
  fetch?: typeof globalThis.fetch;
}

/**
 * Typed JSON fetch helper for multipart uploads, Better Auth endpoints,
 * accept-invite, and custom calls that bypass Hono RPC while enforcing the
 * exact same cookie + `X-Workspace-Id` + zero-Authorization invariants.
 */
export async function apiFetchJson<T>(
  url: string,
  init: ApiFetchJsonInit = {},
): Promise<T> {
  const {
    workspaceId,
    getWorkspaceId,
    json,
    fetch: customFetch,
    headers: rawHeaders,
    body: rawBody,
    ...restInit
  } = init;

  const headers = new Headers(rawHeaders);
  let body = rawBody;

  if (json !== undefined && body === undefined) {
    body = JSON.stringify(json);
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
  }

  // Never set Content-Type manually for FormData (browser must generate boundary).
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    headers.delete("content-type");
  }

  const hasWorkspaceOverride = workspaceId !== undefined;
  const wrappedFetch = createBrowserApiFetch(
    getWorkspaceId ?? getActiveWorkspaceId,
    customFetch,
    hasWorkspaceOverride
      ? { hasWorkspaceOverride: true, workspaceOverride: workspaceId }
      : {},
  );
  const res = await wrappedFetch(url, {
    ...restInit,
    headers,
    body,
  });

  return parseApiResponse<T>(res);
}
