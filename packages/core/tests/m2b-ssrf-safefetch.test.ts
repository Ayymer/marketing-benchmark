import http from "node:http";
import type https from "node:https";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkPublicIp,
  createSafeFetch,
  createUrlValidator,
  type DnsLookupFn,
  PERCA_USER_AGENT,
  type PinnedConnectionMeta,
  type PinnedRequestTransport,
  SsrfBlockedError,
  safeFetch,
  validatePublicUrl,
} from "../src/net/index.js";

const PUBLIC_IP_V4 = "93.184.216.34";

/**
 * Helper transport that verifies `safeFetch` ALWAYS supplies explicit pre-validated
 * `PinnedConnectionMeta` (`pinnedAddress`, `family`, `url`) plus socket-level DNS
 * pinning (`options.lookup`, `options.agent === false`, `Host` header, and
 * HTTPS `servername`) and routes the real Node `http.request` to our local
 * ephemeral test server (`127.0.0.1:<port>`) — zero live internet traffic.
 */
function createEphemeralPinnedTransport(
  serverPort: number,
  recorded: {
    pinnedIps: string[];
    pinnedMetaIps?: string[];
    hosts: string[];
    lookupCalled: number;
    servernames: Array<string | undefined>;
    agentValues: unknown[];
  },
): PinnedRequestTransport {
  const httpRequest: NonNullable<PinnedRequestTransport["httpRequest"]> = (
    options: http.RequestOptions,
    cb: (res: http.IncomingMessage) => void,
    pinned: PinnedConnectionMeta,
  ) => {
    recorded.agentValues.push(options.agent);
    recorded.pinnedMetaIps?.push(pinned.pinnedAddress);
    const headers = (options.headers ?? {}) as Record<string, string>;
    recorded.hosts.push(String(headers.host ?? ""));

    // Invoke the pinned lookup callback explicitly to prove it returns ONLY the pre-validated IP!
    const lookupFn = options.lookup;
    if (typeof lookupFn === "function" && options.hostname) {
      recorded.lookupCalled++;
      lookupFn(options.hostname, { family: 4 }, (err, addr) => {
        if (!err && typeof addr === "string") {
          recorded.pinnedIps.push(addr);
        }
      });
    }

    return http.request(
      {
        ...options,
        protocol: "http:",
        hostname: "127.0.0.1",
        port: serverPort,
        lookup: undefined,
      },
      cb,
    );
  };

  const httpsRequest: NonNullable<PinnedRequestTransport["httpsRequest"]> = (
    options: https.RequestOptions,
    cb: (res: http.IncomingMessage) => void,
    pinned: PinnedConnectionMeta,
  ) => {
    recorded.servernames.push(options.servername);
    return httpRequest(options, cb, pinned);
  };

  return { httpRequest, httpsRequest };
}

describe("M2b — DNS-Pinned SSRF Guard & Unified safeFetch (Offline)", () => {
  let server: http.Server;
  let serverPort: number;
  let serverHitCount = 0;
  let lastRequestHeaders: http.IncomingHttpHeaders = {};

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      serverHitCount++;
      lastRequestHeaders = req.headers;
      const urlPath = req.url || "/";

      if (urlPath === "/ok-text") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "x-test": "pinned",
        });
        res.end("<html><title>Perca Safe</title></html>");
        return;
      }

      if (urlPath === "/not-modified") {
        res.writeHead(304, {
          etag: '"v2-etag-123"',
          "last-modified": "Wed, 21 Oct 2026 07:28:00 GMT",
        });
        res.end();
        return;
      }

      if (urlPath === "/redirect-to-metadata") {
        res.writeHead(302, {
          location:
            "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
        });
        res.end();
        return;
      }

      if (urlPath === "/redirect-to-gcp-metadata") {
        res.writeHead(302, {
          location: "http://metadata.google.internal/computeMetadata/v1/",
        });
        res.end();
        return;
      }

      if (urlPath === "/redirect-cross-origin") {
        res.writeHead(302, {
          location: "http://other-public.example.test/echo-headers",
        });
        res.end();
        return;
      }

      if (urlPath === "/echo-headers") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(req.headers));
        return;
      }

      if (urlPath === "/redirect-loop") {
        res.writeHead(302, { location: "/redirect-loop" });
        res.end();
        return;
      }

      if (urlPath === "/oversized-declared") {
        const body = Buffer.alloc(10_000, 0x41);
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": String(body.byteLength),
        });
        res.end(body);
        return;
      }

      if (urlPath === "/oversized-chunked") {
        res.writeHead(200, {
          "content-type": "application/pdf",
          "transfer-encoding": "chunked",
        });
        // Stream 10 chunks of 1024 bytes without Content-Length
        let sent = 0;
        const chunk = Buffer.alloc(1024, 0x50);
        const timer = setInterval(() => {
          if (res.destroyed || sent >= 10) {
            clearInterval(timer);
            if (!res.destroyed) res.end();
            return;
          }
          sent++;
          res.write(chunk);
        }, 5);
        req.on("close", () => clearInterval(timer));
        return;
      }

      if (urlPath === "/zip-bomb") {
        const huge = Buffer.alloc(200_000, 0x42);
        const compressed = zlib.gzipSync(huge);
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-encoding": "gzip",
          "content-length": String(compressed.byteLength),
        });
        res.end(compressed);
        return;
      }

      if (urlPath === "/corrupt-gzip") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip",
        });
        res.end(Buffer.from("NOT_VALID_GZIP_STREAM_BYTES_1234567890"));
        return;
      }

      if (urlPath === "/slow-stream") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("chunk-1\n");
        const timer = setTimeout(() => {
          if (!res.destroyed) {
            res.end("chunk-2\n");
          }
        }, 3000);
        req.on("close", () => clearTimeout(timer));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    serverPort = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("blocks every private, loopback, metadata, Docker, Tailscale, ULA, NAT64, and IPv4-mapped IPv6 class", async () => {
    const blockedIps = [
      // Loopback
      "127.0.0.1",
      "127.255.255.254",
      "::1",
      // RFC1918 + Docker bridge
      "10.0.0.1",
      "172.16.0.1",
      "172.17.0.1",
      "172.31.255.254",
      "192.168.1.1",
      // Link-local & cloud metadata
      "169.254.169.254",
      "169.254.0.1",
      "fe80::1",
      "fe80::1%eth0",
      // Tailscale / CGNAT
      "100.64.0.1",
      "100.127.255.254",
      "fd7a:115c:a1e0::1",
      // Unspecified, multicast, reserved
      "0.0.0.0",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "ff02::1",
      // IPv6 ULA & AWS IMDSv6
      "fc00::1",
      "fd00:ec2::254",
      // IPv4-mapped / translated / compatible / NAT64
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:0:127.0.0.1",
      "::ffff:0:0:127.0.0.1",
      "::127.0.0.1",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::10.0.0.1",
      // Documentation / 6to4 / Teredo
      "2001:db8::1",
      "2002:7f00:0001::1",
      "2001:0:4136:e378::1",
    ];

    for (const ip of blockedIps) {
      const check = checkPublicIp(ip);
      expect(check.allowed, `Expected IP ${ip} to be blocked`).toBe(false);
    }

    // Public IPs allowed
    expect(checkPublicIp("93.184.216.34").allowed).toBe(true);
    expect(checkPublicIp("1.1.1.1").allowed).toBe(true);
    expect(checkPublicIp("2606:2800:220:1:248:1893:25c8:1946").allowed).toBe(
      true,
    );

    const blockedUrls = [
      "http://127.0.0.1/admin",
      "http://[::1]/admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.0.1/internal",
      "http://100.64.0.1/tailscale",
      "http://[::ffff:127.0.0.1]/mapped",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.google.internal./computeMetadata/v1/",
      "http://metadata.goog/computeMetadata/v1/",
      "http://host.docker.internal:5432/",
      "http://gateway.docker.internal/",
      "http://localhost/secret",
      "http://api.localhost/secret",
      "http://printer.local/status",
      "http://db.internal/metrics",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "https://user:pass@93.184.216.34/auth",
      "https://93.184.216.34/bad\r\nheader",
    ];

    const validator = createUrlValidator({
      dnsLookup: async () => [{ address: PUBLIC_IP_V4, family: 4 }],
    });

    for (const url of blockedUrls) {
      await expect(
        validator.validatePublicUrl(url),
        `Expected URL ${url} to be SSRF-blocked`,
      ).rejects.toBeInstanceOf(SsrfBlockedError);
    }

    // Multi-record DNS: if ANY returned record is private, reject entire URL!
    await expect(
      validatePublicUrl("https://dual-poison.example.test/", async () => [
        { address: PUBLIC_IP_V4, family: 4 },
        { address: "172.17.0.1", family: 4 },
      ]),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("pins resolved DNS IP at socket level (zero DNS-rebinding TOCTOU) and sets Host + TLS servername", async () => {
    let dnsCalls = 0;
    const rebindingDns: DnsLookupFn = async () => {
      dnsCalls++;
      // First call returns public IP; a hypothetical second call would rebind to loopback!
      if (dnsCalls === 1) {
        return [{ address: PUBLIC_IP_V4, family: 4 }];
      }
      return [{ address: "127.0.0.1", family: 4 }];
    };

    const recorded = {
      pinnedIps: [] as string[],
      hosts: [] as string[],
      lookupCalled: 0,
      servernames: [] as Array<string | undefined>,
      agentValues: [] as unknown[],
    };
    const transport = createEphemeralPinnedTransport(serverPort, recorded);

    const res = await safeFetch("https://rebind-check.example.test/ok-text", {
      dnsLookup: rebindingDns,
      transport,
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.text).toContain("Perca Safe");
    // DNS lookup happened ONCE; socket used pinned IP, never re-queried DNS!
    expect(dnsCalls).toBe(1);
    expect(recorded.lookupCalled).toBe(1);
    expect(recorded.pinnedIps).toEqual([PUBLIC_IP_V4]);
    expect(recorded.hosts).toEqual(["rebind-check.example.test"]);
    expect(recorded.servernames).toEqual(["rebind-check.example.test"]);
    expect(recorded.agentValues).toEqual([false]);
    // Neutral default headers
    expect(lastRequestHeaders["user-agent"]).toBe(PERCA_USER_AGENT);
    expect(lastRequestHeaders.cookie).toBeUndefined();
    expect(lastRequestHeaders.authorization).toBeUndefined();
  });

  it("blocks redirects to private/metadata IPs, enforces redirect caps, and strips sensitive headers cross-origin", async () => {
    const publicDns: DnsLookupFn = async () => [
      { address: PUBLIC_IP_V4, family: 4 },
    ];
    const recorded = {
      pinnedIps: [] as string[],
      hosts: [] as string[],
      lookupCalled: 0,
      servernames: [] as Array<string | undefined>,
      agentValues: [] as unknown[],
    };
    const transport = createEphemeralPinnedTransport(serverPort, recorded);

    const metaRes = await safeFetch(
      "http://public.example.test/redirect-to-metadata",
      { dnsLookup: publicDns, transport },
    );
    expect(metaRes.ok).toBe(false);
    expect(metaRes.ssrfBlocked).toBe(true);
    expect(metaRes.errorCode).toBe("SSRF_BLOCKED");

    const gcpMetaRes = await safeFetch(
      "http://public.example.test/redirect-to-gcp-metadata",
      { dnsLookup: publicDns, transport },
    );
    expect(gcpMetaRes.ok).toBe(false);
    expect(gcpMetaRes.ssrfBlocked).toBe(true);

    // Cross-origin redirect strips Authorization / Cookie / X-Treg-Token
    const crossOriginRes = await safeFetch(
      "http://public.example.test/redirect-cross-origin",
      {
        dnsLookup: publicDns,
        transport,
        headers: {
          authorization: "Bearer secret-token",
          cookie: "sid=secret",
          "x-treg-token": "treg_live_secret_1234",
          "x-custom-safe": "kept",
        },
      },
    );
    expect(crossOriginRes.ok).toBe(true);
    expect(crossOriginRes.redirected).toBe(true);
    const echoed = JSON.parse(crossOriginRes.text) as Record<string, string>;
    expect(echoed.authorization).toBeUndefined();
    expect(echoed.cookie).toBeUndefined();
    expect(echoed["x-treg-token"]).toBeUndefined();
    expect(echoed["x-custom-safe"]).toBe("kept");

    // Redirect loop bounded by maxRedirects
    const loopRes = await safeFetch(
      "http://public.example.test/redirect-loop",
      {
        dnsLookup: publicDns,
        transport,
        maxRedirects: 2,
      },
    );
    expect(loopRes.ok).toBe(false);
    expect(loopRes.errorCode).toBe("TOO_MANY_REDIRECTS");
  });

  it("enforces binary maxBytes on declared Content-Length, chunked streaming, and gzip zip-bombs", async () => {
    const publicDns: DnsLookupFn = async () => [
      { address: PUBLIC_IP_V4, family: 4 },
    ];
    const transport = createEphemeralPinnedTransport(serverPort, {
      pinnedIps: [],
      hosts: [],
      lookupCalled: 0,
      servernames: [],
      agentValues: [],
    });

    // 1. Declared Content-Length > maxBytes -> 413 MEDIA_TOO_LARGE
    const declaredRes = await safeFetch(
      "http://public.example.test/oversized-declared",
      {
        dnsLookup: publicDns,
        transport,
        allowBinary: true,
        maxBytes: 2048,
      },
    );
    expect(declaredRes.ok).toBe(false);
    expect(declaredRes.status).toBe(413);
    expect(declaredRes.errorCode).toBe("MEDIA_TOO_LARGE");
    expect(declaredRes.truncated).toBe(true);
    expect(declaredRes.buffer).toBeUndefined();

    // 2. Chunked stream (no Content-Length) exceeding maxBytes -> aborted live with 413
    const chunkedRes = await safeFetch(
      "http://public.example.test/oversized-chunked",
      {
        dnsLookup: publicDns,
        transport,
        allowBinary: true,
        maxBytes: 2500,
      },
    );
    expect(chunkedRes.ok).toBe(false);
    expect(chunkedRes.status).toBe(413);
    expect(chunkedRes.errorCode).toBe("MEDIA_TOO_LARGE");
    expect(chunkedRes.truncated).toBe(true);
    expect(chunkedRes.buffer).toBeUndefined();

    // 3. Gzip zip-bomb (small compressed payload expanding > maxBytes) -> 413
    const zipRes = await safeFetch("http://public.example.test/zip-bomb", {
      dnsLookup: publicDns,
      transport,
      allowBinary: true,
      maxBytes: 4096,
      headers: { "accept-encoding": "gzip" },
    });
    expect(zipRes.ok).toBe(false);
    expect(zipRes.status).toBe(413);
    expect(zipRes.errorCode).toBe("MEDIA_TOO_LARGE");
    expect(zipRes.buffer).toBeUndefined();
  });

  it("preserves 304 Not Modified headers and supports AbortSignal cancellation + timeout", async () => {
    const publicDns: DnsLookupFn = async () => [
      { address: PUBLIC_IP_V4, family: 4 },
    ];
    const transport = createEphemeralPinnedTransport(serverPort, {
      pinnedIps: [],
      hosts: [],
      lookupCalled: 0,
      servernames: [],
      agentValues: [],
    });
    const boundSafeFetch = createSafeFetch({ dnsLookup: publicDns, transport });

    // 304 Not Modified preservation
    const res304 = await boundSafeFetch(
      "http://public.example.test/not-modified",
      {
        allowBinary: true,
        headers: { "if-none-match": '"v2-etag-123"' },
      },
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.etag).toBe('"v2-etag-123"');
    expect(res304.headers["last-modified"]).toBe(
      "Wed, 21 Oct 2026 07:28:00 GMT",
    );
    expect(res304.error).toBeUndefined();
    expect(res304.text).toBe("");

    // Pre-aborted AbortSignal makes 0 network hits
    const hitsBefore = serverHitCount;
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedPre = await safeFetch("http://public.example.test/ok-text", {
      dnsLookup: publicDns,
      transport,
      signal: preAborted.signal,
    });
    expect(abortedPre.ok).toBe(false);
    expect(abortedPre.errorCode).toBe("ABORTED");
    expect(serverHitCount).toBe(hitsBefore);

    // Mid-stream AbortSignal cancels slow response promptly
    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(), 80);
    const t0 = Date.now();
    const abortedMid = await safeFetch(
      "http://public.example.test/slow-stream",
      {
        dnsLookup: publicDns,
        transport,
        signal: midAbort.signal,
        timeoutMs: 5000,
      },
    );
    expect(abortedMid.ok).toBe(false);
    expect(abortedMid.errorCode).toBe("ABORTED");
    expect(Date.now() - t0).toBeLessThan(1500);

    // Hard timeout triggers TIMEOUT error
    const timedOut = await safeFetch("http://public.example.test/slow-stream", {
      dnsLookup: publicDns,
      transport,
      timeoutMs: 80,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.errorCode).toBe("TIMEOUT");
  });

  it("P1.3, P1.4, P1.5, P1.9: aborts/times out stalled DNS, tears down corrupt gzip, allows 304 with maxRedirects:0, and strips credentials/queries from SSRF errors", async () => {
    const publicDns: DnsLookupFn = async () => [
      { address: PUBLIC_IP_V4, family: 4 },
    ];
    const transport = createEphemeralPinnedTransport(serverPort, {
      pinnedIps: [],
      hosts: [],
      lookupCalled: 0,
      servernames: [],
      agentValues: [],
    });

    // P1.3: Stalled DNS lookup times out cleanly within timeoutMs
    const neverResolvingDns: DnsLookupFn = () => new Promise(() => undefined);
    const t0 = Date.now();
    const dnsTimeout = await safeFetch("https://stalled-dns.example.test/ok", {
      dnsLookup: neverResolvingDns,
      transport,
      timeoutMs: 80,
    });
    expect(dnsTimeout.ok).toBe(false);
    expect(dnsTimeout.errorCode).toBe("TIMEOUT");
    expect(Date.now() - t0).toBeLessThan(1000);

    // P1.3: Stalled DNS lookup aborts promptly on AbortSignal
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t1 = Date.now();
    const dnsAbort = await safeFetch("https://stalled-dns.example.test/ok", {
      dnsLookup: neverResolvingDns,
      transport,
      timeoutMs: 5000,
      signal: ac.signal,
    });
    expect(dnsAbort.ok).toBe(false);
    expect(dnsAbort.errorCode).toBe("ABORTED");
    expect(Date.now() - t1).toBeLessThan(1000);

    // P1.4: Corrupt gzip stream destroys req/res/decompressor cleanly and returns NETWORK_ERROR
    const corruptGzip = await safeFetch(
      "http://public.example.test/corrupt-gzip",
      {
        dnsLookup: publicDns,
        transport,
        timeoutMs: 2000,
      },
    );
    expect(corruptGzip.ok).toBe(false);
    expect(corruptGzip.errorCode).toBe("NETWORK_ERROR");

    // P1.5: 304 Not Modified succeeds cleanly even when maxRedirects === 0
    const res304NoRedirect = await safeFetch(
      "http://public.example.test/not-modified",
      {
        dnsLookup: publicDns,
        transport,
        allowBinary: true,
        maxRedirects: 0,
        headers: { "if-none-match": '"v2-etag-123"' },
      },
    );
    expect(res304NoRedirect.status).toBe(304);
    expect(res304NoRedirect.headers.etag).toBe('"v2-etag-123"');
    expect(res304NoRedirect.error).toBeUndefined();
    expect(res304NoRedirect.errorCode).toBeUndefined();

    // P1.5: Actual 302 redirect is still blocked when maxRedirects === 0
    const res302Blocked = await safeFetch(
      "http://public.example.test/redirect-cross-origin",
      {
        dnsLookup: publicDns,
        transport,
        maxRedirects: 0,
      },
    );
    expect(res302Blocked.ok).toBe(false);
    expect(res302Blocked.status).toBe(302);
    expect(res302Blocked.errorCode).toBe("REDIRECT_BLOCKED");

    // P1.9: SSRF error messages strip embedded credentials, paths, and query tokens
    let ssrfErr: unknown;
    try {
      await validatePublicUrl(
        "https://admin:SUPER_SECRET_PASS@169.254.169.254/latest/secret?api_key=TOP_SECRET_TOKEN#frag",
      );
    } catch (err) {
      ssrfErr = err;
    }
    expect(ssrfErr).toBeInstanceOf(SsrfBlockedError);
    const errObj = ssrfErr as SsrfBlockedError;
    expect(errObj.url).toBe("https://169.254.169.254");
    expect(errObj.message).not.toContain("SUPER_SECRET_PASS");
    expect(errObj.message).not.toContain("TOP_SECRET_TOKEN");
    expect(errObj.message).not.toContain("/latest/secret");

    // P1.2: Expired deadline + blocked URL or late DNS SSRF rejection emits ZERO unhandledRejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // Case A: expired deadline (timeoutMs: 0) with blocked IP literal never invokes validatePublicUrl
      const expiredRes = await safeFetch("http://169.254.169.254/metadata", {
        timeoutMs: 0,
        transport,
      });
      expect(expiredRes.ok).toBe(false);
      expect(expiredRes.errorCode).toBe("TIMEOUT");

      // Case B: DNS lookup resolves to private IP AFTER timeout already fired
      const latePrivateDns: DnsLookupFn = () =>
        new Promise((resolve) => {
          setTimeout(() => resolve([{ address: "127.0.0.1", family: 4 }]), 60);
        });
      const lateRejectRes = await safeFetch(
        "https://late-private.example.test/ok",
        {
          dnsLookup: latePrivateDns,
          transport,
          timeoutMs: 20,
        },
      );
      expect(lateRejectRes.ok).toBe(false);
      expect(lateRejectRes.errorCode).toBe("TIMEOUT");

      // Wait past the late DNS rejection to prove zero unhandledRejection fires
      await new Promise((r) => setTimeout(r, 100));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
