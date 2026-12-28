import { describe, expect, it, vi } from "vitest";
import { checkPublicIp, SsrfBlockedError, validatePublicUrl } from "@/lib/net/ssrf";
import { safeFetch } from "@/lib/net/safe-fetch";

describe("SSRF public-address guardrails", () => {
  it("blocks loopback, RFC1918, metadata, ULA, and CGNAT/Tailscale IP literals", () => {
    const blocked = [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.254",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:100.64.0.1",
    ];
    for (const ip of blocked) {
      const check = checkPublicIp(ip);
      expect(check.allowed, `Expected ${ip} to be blocked`).toBe(false);
    }

    const allowed = ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"];
    for (const ip of allowed) {
      const check = checkPublicIp(ip);
      expect(check.allowed, `Expected ${ip} to be allowed`).toBe(true);
    }
  });

  it("blocks direct fetches to 127.0.0.1, 100.64.0.1, 169.254.169.254, and localhost", async () => {
    const mockFetch = vi.fn();

    for (const url of [
      "http://127.0.0.1:8080/admin",
      "http://100.64.0.1/internal",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost:3000/api/settings/vault",
      "file:///etc/passwd",
    ]) {
      await expect(validatePublicUrl(url)).rejects.toThrow(SsrfBlockedError);
      const res = await safeFetch(url, { fetchImpl: mockFetch });
      expect(res.ok).toBe(false);
      expect(res.ssrfBlocked).toBe(true);
    }

    // Outbound fetch MUST NEVER be invoked when SSRF guard blocks
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("blocks DNS rebinding / hostnames resolving to private IPs", async () => {
    const fakeLookup = vi.fn(async () => [{ address: "100.64.0.1", family: 4 }]);
    const mockFetch = vi.fn();

    const res = await safeFetch("https://rebind.evil.test/", {
      dnsLookup: fakeLookup,
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(false);
    expect(res.ssrfBlocked).toBe(true);
    expect(res.error).toContain("100.64.0.1");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("validates EVERY redirect hop manually and blocks redirects to private IPs", async () => {
    const fakeLookup = vi.fn(async (host: string) => {
      if (host === "public.example") return [{ address: "93.184.216.34", family: 4 }];
      if (host === "internal.hop") return [{ address: "169.254.169.254", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    });

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://public.example/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      if (url === "https://public.example/hop-dns") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://internal.hop/secret" },
        });
      }
      return new Response("ok", { status: 200 });
    });

    const r1 = await safeFetch("https://public.example/start", {
      dnsLookup: fakeLookup,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(r1.ok).toBe(false);
    expect(r1.ssrfBlocked).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    mockFetch.mockClear();
    const r2 = await safeFetch("https://public.example/hop-dns", {
      dnsLookup: fakeLookup,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(r2.ok).toBe(false);
    expect(r2.ssrfBlocked).toBe(true);
    expect(r2.error).toContain("169.254.169.254");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("enforces max 3 redirect hops", async () => {
    const fakeLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    let hop = 0;
    const mockFetch = vi.fn(async () => {
      hop++;
      return new Response(null, {
        status: 302,
        headers: { location: `https://public.example/step-${hop}` },
      });
    });

    const res = await safeFetch("https://public.example/step-0", {
      dnsLookup: fakeLookup,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Exceeded maximum redirect hops");
    expect(mockFetch).toHaveBeenCalledTimes(4); // initial + 3 hops
  });
});
