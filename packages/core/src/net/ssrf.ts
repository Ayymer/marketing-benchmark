import dns from "node:dns/promises";
import net from "node:net";
import type { UrlValidatorPort } from "../ports/index.js";

/**
 * Formats a URL for error messages strictly as `scheme://host` (stripping
 * embedded credentials, path, query string, and fragment) so secrets carried
 * in URLs can never leak into logs or thrown errors.
 */
export function formatSafeUrlForError(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "[redacted-url]";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.host
        ? `${parsed.protocol}//${parsed.host}`
        : `${parsed.protocol}//[redacted-host]`;
    }
    return `${parsed.protocol}//[redacted]`;
  } catch {
    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
    return schemeMatch ? `${schemeMatch[1]}://[redacted]` : "[redacted-url]";
  }
}

export class SsrfBlockedError extends Error {
  public readonly code = "SSRF_BLOCKED" as const;
  public readonly httpStatus = 403 as const;
  public readonly url: string;
  public readonly reason: string;
  public readonly blockedIp?: string;

  constructor(url: string, reason: string, blockedIp?: string) {
    const safeUrl = formatSafeUrlForError(url);
    super(
      `SSRF blocked (${safeUrl}): ${reason}${blockedIp ? ` [${blockedIp}]` : ""}`,
    );
    this.name = "SsrfBlockedError";
    this.url = safeUrl;
    this.reason = reason;
    this.blockedIp = blockedIp;
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

function inIpv4Cidr(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

const BLOCKED_IPV4_RANGES: ReadonlyArray<{
  cidr: string;
  base: string;
  prefix: number;
  label: string;
}> = [
  {
    cidr: "0.0.0.0/8",
    base: "0.0.0.0",
    prefix: 8,
    label: "unspecified/current network",
  },
  { cidr: "10.0.0.0/8", base: "10.0.0.0", prefix: 8, label: "RFC1918 private" },
  {
    cidr: "100.64.0.0/10",
    base: "100.64.0.0",
    prefix: 10,
    label: "CGNAT/Tailscale shared address space",
  },
  { cidr: "127.0.0.0/8", base: "127.0.0.0", prefix: 8, label: "loopback" },
  {
    cidr: "169.254.0.0/16",
    base: "169.254.0.0",
    prefix: 16,
    label: "link-local/cloud metadata",
  },
  {
    cidr: "172.16.0.0/12",
    base: "172.16.0.0",
    prefix: 12,
    label: "RFC1918 private / Docker bridge",
  },
  {
    cidr: "192.0.0.0/24",
    base: "192.0.0.0",
    prefix: 24,
    label: "IETF protocol assignments",
  },
  { cidr: "192.0.2.0/24", base: "192.0.2.0", prefix: 24, label: "TEST-NET-1" },
  {
    cidr: "192.88.99.0/24",
    base: "192.88.99.0",
    prefix: 24,
    label: "6to4 relay anycast",
  },
  {
    cidr: "192.168.0.0/16",
    base: "192.168.0.0",
    prefix: 16,
    label: "RFC1918 private",
  },
  {
    cidr: "198.18.0.0/15",
    base: "198.18.0.0",
    prefix: 15,
    label: "benchmarking",
  },
  {
    cidr: "198.51.100.0/24",
    base: "198.51.100.0",
    prefix: 24,
    label: "TEST-NET-2",
  },
  {
    cidr: "203.0.113.0/24",
    base: "203.0.113.0",
    prefix: 24,
    label: "TEST-NET-3",
  },
  { cidr: "224.0.0.0/4", base: "224.0.0.0", prefix: 4, label: "multicast" },
  {
    cidr: "240.0.0.0/4",
    base: "240.0.0.0",
    prefix: 4,
    label: "reserved/broadcast",
  },
];

const BLOCKED_EXACT_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "host.docker.internal",
  "gateway.docker.internal",
  "kubernetes.default.svc",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".metadata.goog",
  ".cluster.local",
] as const;

function expandIpv6(ip: string): number[] | null {
  const clean = ip.toLowerCase();
  if (clean.includes("%")) return null;

  let normalized = clean;
  const lastColon = clean.lastIndexOf(":");
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes(".")) {
    const v4Part = clean.slice(lastColon + 1);
    const v4Int = ipv4ToInt(v4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    normalized = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];

  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;

  const groups = [
    ...left,
    ...(halves.length === 2 ? Array<string>(missing).fill("0") : []),
    ...right,
  ];
  if (groups.length !== 8) return null;

  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(Number.parseInt(g, 16));
  }
  return nums;
}

/**
 * Checks whether an IPv4 or IPv6 address is strictly a globally routable public IP.
 * Blocks loopback, RFC1918 (incl. Docker bridge), link-local & cloud metadata,
 * Tailscale/CGNAT (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), multicast, unspecified,
 * reserved, IPv6 ULA (`fc00::/7`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`),
 * IPv4-mapped/translated IPv6 (`::ffff:0:0/96`, `::ffff:0:0:0/96`), 6to4, Teredo,
 * and scoped zone-ID addresses.
 */
export function checkPublicIp(rawIp: string): {
  allowed: boolean;
  reason?: string;
} {
  const ip = String(rawIp || "")
    .trim()
    .replace(/^\[|\]$/g, "");

  if (!ip) {
    return { allowed: false, reason: "Empty IP address" };
  }

  if (ip.includes("%")) {
    return {
      allowed: false,
      reason: "Blocked scoped IPv6 address with zone identifier",
    };
  }

  const version = net.isIP(ip);

  if (version === 4) {
    const ipInt = ipv4ToInt(ip);
    if (ipInt === null) {
      return { allowed: false, reason: "Invalid IPv4 address" };
    }
    for (const range of BLOCKED_IPV4_RANGES) {
      if (inIpv4Cidr(ipInt, range.base, range.prefix)) {
        return {
          allowed: false,
          reason: `Blocked IPv4 range ${range.cidr} (${range.label})`,
        };
      }
    }
    return { allowed: true };
  }

  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) {
      return { allowed: false, reason: "Invalid IPv6 address" };
    }

    const g0 = groups[0] ?? 0;
    const g1 = groups[1] ?? 0;
    const g2 = groups[2] ?? 0;
    const g3 = groups[3] ?? 0;
    const g4 = groups[4] ?? 0;
    const g5 = groups[5] ?? 0;
    const g7 = groups[7] ?? 0;

    if (groups.every((g) => g === 0)) {
      return {
        allowed: false,
        reason: "Blocked IPv6 unspecified address (::)",
      };
    }
    if (groups.slice(0, 7).every((g) => g === 0) && g7 === 1) {
      return { allowed: false, reason: "Blocked IPv6 loopback (::1)" };
    }
    // Deprecated IPv4-compatible IPv6 (::/96)
    if (groups.slice(0, 6).every((g) => g === 0)) {
      return {
        allowed: false,
        reason: "Blocked IPv4-compatible IPv6 range (::/96)",
      };
    }
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (groups.slice(0, 5).every((g) => g === 0) && g5 === 0xffff) {
      return {
        allowed: false,
        reason: "Blocked IPv4-mapped IPv6 range (::ffff:0:0/96)",
      };
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96)
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0xffff &&
      g5 === 0
    ) {
      return {
        allowed: false,
        reason: "Blocked IPv4-translated IPv6 range (::ffff:0:0:0/96)",
      };
    }
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (g0 === 0x0064 && g1 === 0xff9b) {
      if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
        return {
          allowed: false,
          reason: "Blocked IPv6 NAT64 well-known range (64:ff9b::/96)",
        };
      }
      if (g2 === 0x0001) {
        return {
          allowed: false,
          reason: "Blocked IPv6 NAT64 local-use range (64:ff9b:1::/48)",
        };
      }
    }
    // Discard-only (100::/64)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
      return {
        allowed: false,
        reason: "Blocked IPv6 discard-only range (100::/64)",
      };
    }
    // Teredo (2001::/32)
    if (g0 === 0x2001 && g1 === 0x0000) {
      return {
        allowed: false,
        reason: "Blocked IPv6 Teredo tunnel range (2001::/32)",
      };
    }
    // Documentation (2001:db8::/32)
    if (g0 === 0x2001 && g1 === 0x0db8) {
      return {
        allowed: false,
        reason: "Blocked IPv6 documentation range (2001:db8::/32)",
      };
    }
    // 6to4 (2002::/16)
    if (g0 === 0x2002) {
      return {
        allowed: false,
        reason: "Blocked IPv6 6to4 tunnel range (2002::/16)",
      };
    }
    // ULA (fc00::/7 — includes Tailscale fd7a:115c:a1e0::/48 & AWS IMDSv6 fd00:ec2::254)
    if ((g0 & 0xfe00) === 0xfc00) {
      return { allowed: false, reason: "Blocked IPv6 ULA (fc00::/7)" };
    }
    // Link-local (fe80::/10)
    if ((g0 & 0xffc0) === 0xfe80) {
      return { allowed: false, reason: "Blocked IPv6 link-local (fe80::/10)" };
    }
    // Deprecated site-local (fec0::/10)
    if ((g0 & 0xffc0) === 0xfec0) {
      return {
        allowed: false,
        reason: "Blocked IPv6 site-local (fec0::/10)",
      };
    }
    // Multicast (ff00::/8)
    if ((g0 & 0xff00) === 0xff00) {
      return { allowed: false, reason: "Blocked IPv6 multicast (ff00::/8)" };
    }
    // Defense-in-depth: only IANA Global Unicast IPv6 (2000::/3) is publicly routable
    if ((g0 & 0xe000) !== 0x2000) {
      return {
        allowed: false,
        reason:
          "Blocked non-global IPv6 address (outside 2000::/3 global unicast)",
      };
    }

    return { allowed: true };
  }

  return { allowed: false, reason: `Unrecognized IP address: ${rawIp}` };
}

export function isBlockedHostname(rawHostname: string): boolean {
  const normalized = String(rawHostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");

  if (!normalized) return true;
  if (BLOCKED_EXACT_HOSTNAMES.has(normalized)) return true;
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true;
  }
  return false;
}

export interface ValidatedUrlTarget {
  href: string;
  parsedUrl: URL;
  hostname: string;
  resolvedIps: string[];
  resolvedAddresses: ResolvedAddress[];
}

/**
 * Creates a Node.js `net.LookupFunction` pinned exclusively to the already-validated
 * IP addresses for a single hop's hostname, preventing DNS rebinding TOCTOU between
 * validation and socket connect while preserving the original hostname for `Host` and
 * TLS SNI (`servername`).
 */
export function createPinnedLookup(
  expectedHostname: string,
  pinnedAddresses: ResolvedAddress[],
): net.LookupFunction {
  const normalizedExpected = expectedHostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const normalizedList: ResolvedAddress[] = pinnedAddresses.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));

  return ((hostname: string, optionsOrCb: unknown, maybeCb?: unknown) => {
    const callback = (
      typeof optionsOrCb === "function" ? optionsOrCb : maybeCb
    ) as (
      err: NodeJS.ErrnoException | null,
      address?: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    const options =
      typeof optionsOrCb === "object" && optionsOrCb !== null
        ? (optionsOrCb as { all?: boolean; family?: number })
        : {};

    const reqHost = String(hostname || "")
      .toLowerCase()
      .replace(/^\[|\]$/g, "");

    if (reqHost !== normalizedExpected) {
      const err = new SsrfBlockedError(
        hostname,
        `Pinned DNS lookup rejected unexpected hostname "${reqHost}" (expected "${normalizedExpected}")`,
      ) as NodeJS.ErrnoException;
      err.code = "EACCES";
      process.nextTick(() => callback(err));
      return;
    }

    if (normalizedList.length === 0) {
      const err = new Error(
        `No pinned addresses available for "${normalizedExpected}"`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      process.nextTick(() => callback(err));
      return;
    }

    const familyFilter =
      options.family === 4 || options.family === 6 ? options.family : undefined;
    const filtered = familyFilter
      ? normalizedList.filter((a) => a.family === familyFilter)
      : normalizedList;

    if (filtered.length === 0) {
      const err = new Error(
        `No pinned IPv${familyFilter} address available for "${normalizedExpected}"`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      process.nextTick(() => callback(err));
      return;
    }

    if (options.all) {
      process.nextTick(() =>
        callback(
          null,
          filtered.map((a) => ({ address: a.address, family: a.family })),
        ),
      );
      return;
    }

    const chosen = filtered[0];
    if (!chosen) {
      const err = new Error(
        `No pinned address available for "${normalizedExpected}"`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      process.nextTick(() => callback(err));
      return;
    }
    process.nextTick(() => callback(null, chosen.address, chosen.family));
  }) as net.LookupFunction;
}

/**
 * Validates that a URL uses http/https, has no control chars, embedded credentials,
 * or forbidden hostnames, and resolves EXCLUSIVELY to globally routable public IPs.
 */
export async function validatePublicUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<ValidatedUrlTarget> {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new SsrfBlockedError(
      rawUrl,
      "URL contains illegal control characters",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(rawUrl, "Malformed URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(
      rawUrl,
      `Disallowed protocol "${parsed.protocol}"`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(
      rawUrl,
      "URLs with embedded credentials are not allowed",
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new SsrfBlockedError(rawUrl, "Missing hostname");
  }

  if (isBlockedHostname(hostname)) {
    throw new SsrfBlockedError(
      rawUrl,
      `Disallowed internal/metadata hostname "${hostname}"`,
    );
  }

  // If hostname is an IP literal (IPv4 or IPv6), validate directly without DNS
  const literalFamily = net.isIP(hostname.split("%")[0] ?? hostname);
  if (literalFamily !== 0) {
    const check = checkPublicIp(hostname);
    if (!check.allowed) {
      throw new SsrfBlockedError(
        rawUrl,
        check.reason || "Private IP literal",
        hostname,
      );
    }
    const family: 4 | 6 = literalFamily === 6 ? 6 : 4;
    return {
      href: parsed.href,
      parsedUrl: parsed,
      hostname,
      resolvedIps: [hostname],
      resolvedAddresses: [{ address: hostname, family }],
    };
  }

  // Resolve ALL A/AAAA records and validate EVERY returned address before connecting
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupFn(hostname);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SsrfBlockedError(
      rawUrl,
      `DNS resolution failed for "${hostname}": ${msg}`,
    );
  }

  if (!addresses || addresses.length === 0) {
    throw new SsrfBlockedError(
      rawUrl,
      `DNS resolution returned no addresses for "${hostname}"`,
    );
  }

  const resolvedAddresses: ResolvedAddress[] = [];
  for (const entry of addresses) {
    const check = checkPublicIp(entry.address);
    if (!check.allowed) {
      throw new SsrfBlockedError(
        rawUrl,
        `Hostname "${hostname}" resolved to non-public address: ${check.reason}`,
        entry.address,
      );
    }
    const detectedFamily = net.isIP(entry.address);
    const family: 4 | 6 = entry.family === 6 || detectedFamily === 6 ? 6 : 4;
    resolvedAddresses.push({ address: entry.address, family });
  }

  return {
    href: parsed.href,
    parsedUrl: parsed,
    hostname,
    resolvedIps: resolvedAddresses.map((a) => a.address),
    resolvedAddresses,
  };
}

/**
 * Creates a `UrlValidatorPort` bound to an optional custom `dnsLookup`.
 */
export function createUrlValidator(
  options: { dnsLookup?: DnsLookupFn } = {},
): UrlValidatorPort {
  return {
    async validatePublicUrl(url: string) {
      const target = await validatePublicUrl(url, options.dnsLookup);
      return { href: target.href };
    },
  };
}
