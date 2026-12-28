import dns from "node:dns/promises";
import net from "node:net";

export class SsrfBlockedError extends Error {
  public readonly url: string;
  public readonly reason: string;
  public readonly blockedIp?: string;

  constructor(url: string, reason: string, blockedIp?: string) {
    super(`SSRF blocked (${url}): ${reason}${blockedIp ? ` [${blockedIp}]` : ""}`);
    this.name = "SsrfBlockedError";
    this.url = url;
    this.reason = reason;
    this.blockedIp = blockedIp;
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string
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

const BLOCKED_IPV4_RANGES: Array<{ cidr: string; base: string; prefix: number; label: string }> = [
  { cidr: "0.0.0.0/8", base: "0.0.0.0", prefix: 8, label: "unspecified/current network" },
  { cidr: "10.0.0.0/8", base: "10.0.0.0", prefix: 8, label: "RFC1918 private" },
  { cidr: "100.64.0.0/10", base: "100.64.0.0", prefix: 10, label: "CGNAT/Tailscale shared address space" },
  { cidr: "127.0.0.0/8", base: "127.0.0.0", prefix: 8, label: "loopback" },
  { cidr: "169.254.0.0/16", base: "169.254.0.0", prefix: 16, label: "link-local/cloud metadata" },
  { cidr: "172.16.0.0/12", base: "172.16.0.0", prefix: 12, label: "RFC1918 private" },
  { cidr: "192.0.0.0/24", base: "192.0.0.0", prefix: 24, label: "IETF protocol assignments" },
  { cidr: "192.0.2.0/24", base: "192.0.2.0", prefix: 24, label: "TEST-NET-1" },
  { cidr: "192.168.0.0/16", base: "192.168.0.0", prefix: 16, label: "RFC1918 private" },
  { cidr: "198.18.0.0/15", base: "198.18.0.0", prefix: 15, label: "benchmarking" },
  { cidr: "198.51.100.0/24", base: "198.51.100.0", prefix: 24, label: "TEST-NET-2" },
  { cidr: "203.0.113.0/24", base: "203.0.113.0", prefix: 24, label: "TEST-NET-3" },
  { cidr: "224.0.0.0/4", base: "224.0.0.0", prefix: 4, label: "multicast" },
  { cidr: "240.0.0.0/4", base: "240.0.0.0", prefix: 4, label: "reserved/broadcast" },
];

function expandIpv6(ip: string): number[] | null {
  const clean = ip.split("%")[0].toLowerCase();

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
    ...(halves.length === 2 ? Array(missing).fill("0") : []),
    ...right,
  ];
  if (groups.length !== 8) return null;

  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

/**
 * Checks whether an IPv4 or IPv6 address is strictly a globally routable public IP.
 */
export function checkPublicIp(rawIp: string): { allowed: boolean; reason?: string } {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "");
  const version = net.isIP(ip.split("%")[0]);

  if (version === 4) {
    const ipInt = ipv4ToInt(ip);
    if (ipInt === null) return { allowed: false, reason: "Invalid IPv4 address" };
    for (const range of BLOCKED_IPV4_RANGES) {
      if (inIpv4Cidr(ipInt, range.base, range.prefix)) {
        return { allowed: false, reason: `Blocked IPv4 range ${range.cidr} (${range.label})` };
      }
    }
    return { allowed: true };
  }

  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return { allowed: false, reason: "Invalid IPv6 address" };

    if (groups.every((g) => g === 0)) {
      return { allowed: false, reason: "Blocked IPv6 unspecified address (::)" };
    }
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
      return { allowed: false, reason: "Blocked IPv6 loopback (::1)" };
    }
    const isV4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const isNat64 =
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0;
    if (isV4Mapped || isNat64) {
      const hi = groups[6];
      const lo = groups[7];
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      const v4Check = checkPublicIp(v4);
      if (!v4Check.allowed) {
        return {
          allowed: false,
          reason: `Blocked IPv4-embedded IPv6 (${v4}): ${v4Check.reason}`,
        };
      }
      return { allowed: true };
    }
    if ((groups[0] & 0xfe00) === 0xfc00) {
      return { allowed: false, reason: "Blocked IPv6 ULA (fc00::/7)" };
    }
    if ((groups[0] & 0xffc0) === 0xfe80) {
      return { allowed: false, reason: "Blocked IPv6 link-local (fe80::/10)" };
    }
    if ((groups[0] & 0xff00) === 0xff00) {
      return { allowed: false, reason: "Blocked IPv6 multicast (ff00::/8)" };
    }
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) {
      return { allowed: false, reason: "Blocked IPv6 documentation range (2001:db8::/32)" };
    }
    return { allowed: true };
  }

  return { allowed: false, reason: `Unrecognized IP address: ${rawIp}` };
}

export interface ValidatedUrlTarget {
  parsedUrl: URL;
  hostname: string;
  resolvedIps: string[];
  resolvedAddresses: ResolvedAddress[];
}

/**
 * Creates a Node.js `net.LookupFunction` pinned exclusively to the already-validated
 * IP addresses for a single hop's hostname, preventing DNS rebinding between
 * validation and socket connect while preserving the original hostname for Host/TLS SNI.
 */
export function createPinnedLookup(
  expectedHostname: string,
  pinnedAddresses: ResolvedAddress[]
): net.LookupFunction {
  const normalizedExpected = expectedHostname.toLowerCase().replace(/^\[|\]$/g, "");
  const normalizedList: ResolvedAddress[] = pinnedAddresses.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));

  return ((
    hostname: string,
    optionsOrCb: unknown,
    maybeCb?: unknown
  ) => {
    const callback = (
      typeof optionsOrCb === "function" ? optionsOrCb : maybeCb
    ) as (
      err: NodeJS.ErrnoException | null,
      address?: string | Array<{ address: string; family: number }>,
      family?: number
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
        `Pinned DNS lookup rejected unexpected hostname "${reqHost}" (expected "${normalizedExpected}")`
      ) as NodeJS.ErrnoException;
      err.code = "EACCES";
      process.nextTick(() => callback(err));
      return;
    }

    if (normalizedList.length === 0) {
      const err = new Error(
        `No pinned addresses available for "${normalizedExpected}"`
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
        `No pinned IPv${familyFilter} address available for "${normalizedExpected}"`
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      process.nextTick(() => callback(err));
      return;
    }

    if (options.all) {
      process.nextTick(() =>
        callback(
          null,
          filtered.map((a) => ({ address: a.address, family: a.family }))
        )
      );
      return;
    }

    const chosen = filtered[0];
    process.nextTick(() => callback(null, chosen.address, chosen.family));
  }) as net.LookupFunction;
}

/**
 * Validates that a URL uses http/https, has no embedded credentials or forbidden hostnames,
 * and resolves exclusively to publicly routable IP addresses.
 */
export async function validatePublicUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<ValidatedUrlTarget> {
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new SsrfBlockedError(rawUrl, "URL contains illegal control characters");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(rawUrl, "Malformed URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(rawUrl, `Disallowed protocol "${parsed.protocol}"`);
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(rawUrl, "URLs with embedded credentials are not allowed");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new SsrfBlockedError(rawUrl, "Missing hostname");
  }

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new SsrfBlockedError(rawUrl, `Disallowed internal hostname "${hostname}"`);
  }

  // If hostname is already an IP literal, check directly
  const literalFamily = net.isIP(hostname);
  if (literalFamily !== 0) {
    const check = checkPublicIp(hostname);
    if (!check.allowed) {
      throw new SsrfBlockedError(rawUrl, check.reason || "Private IP literal", hostname);
    }
    const family: 4 | 6 = literalFamily === 6 ? 6 : 4;
    return {
      parsedUrl: parsed,
      hostname,
      resolvedIps: [hostname],
      resolvedAddresses: [{ address: hostname, family }],
    };
  }

  // Resolve hostname and validate EVERY returned IP address
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupFn(hostname);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SsrfBlockedError(rawUrl, `DNS resolution failed for "${hostname}": ${msg}`);
  }

  if (!addresses || addresses.length === 0) {
    throw new SsrfBlockedError(rawUrl, `DNS resolution returned no addresses for "${hostname}"`);
  }

  const resolvedAddresses: ResolvedAddress[] = [];
  for (const entry of addresses) {
    const check = checkPublicIp(entry.address);
    if (!check.allowed) {
      throw new SsrfBlockedError(
        rawUrl,
        `Hostname "${hostname}" resolved to non-public address: ${check.reason}`,
        entry.address
      );
    }
    const detectedFamily = net.isIP(entry.address.split("%")[0]);
    const family: 4 | 6 =
      entry.family === 6 || detectedFamily === 6 ? 6 : 4;
    resolvedAddresses.push({ address: entry.address, family });
  }

  return {
    parsedUrl: parsed,
    hostname,
    resolvedIps: resolvedAddresses.map((a) => a.address),
    resolvedAddresses,
  };
}
