// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The host check every navigation, redirect and subrequest of a browsing run passes (workspace decision 0136 C3.9):
 * Cofferdam's own hosts are refused by name; every other host is resolved through an injectable resolver (DoH in
 * production) and refused when any address it resolves to is private, loopback, link-local, CGNAT, ULA, multicast,
 * reserved or a cloud metadata address, or when it does not resolve at all (fail closed).
 *
 * What this does not cover (C3.9, a launch gate in C9): the browser resolves the name again after this check, so DNS
 * rebinding can pass it, and whether Browser Run reaches private ranges at all is unverified.
 */

/** Resolves a host name to its A and AAAA addresses. Throws or answers [] when it cannot. */
export type Resolver = (host: string) => Promise<string[]>;

export type HostVerdict = 'ok' | 'private_host' | 'cofferdam_host';

/**
 * Cofferdam's own hosts, refused by suffix (C3.9). `cofferdam-api.` is the plane's `workers.dev` name
 * (`wrangler.jsonc` `name`), refused under any account subdomain.
 */
export const COFFERDAM_HOST_SUFFIXES: readonly string[] = ['cofferdam.xyz', 'cofferdam.ai'];
export const PLANE_WORKERS_DEV = /^cofferdam-[a-z0-9-]*\.[a-z0-9-]+\.workers\.dev$/;

export function isCofferdamHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return COFFERDAM_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`)) || PLANE_WORKERS_DEV.test(h);
}

function v4Parts(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
}

/** Whether an IPv4 address is outside the public internet. */
function privateV4(p: number[]): boolean {
  const [a, b, c] = p as [number, number, number, number];
  return (
    a === 0 || // this network
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT, also Alibaba's metadata 100.100.100.200
    (a === 169 && b === 254) || // link-local and the metadata address 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Expands an IPv6 address into eight 16-bit groups; null when it is not one. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  // A dotted IPv4 tail (::ffff:10.0.0.1) becomes its two hex groups before the parse.
  const v4 = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (v4) {
    const p = v4Parts(v4[1]!);
    if (!p || !s.slice(0, -v4[1]!.length).endsWith(':')) return null;
    s = s.slice(0, -v4[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Whether an IP literal (v4 or v6) is outside the public internet; an unparseable one counts as private. */
export function isPrivateAddress(ip: string): boolean {
  const p4 = v4Parts(ip);
  if (p4) return privateV4(p4);
  const g = v6Groups(ip);
  if (!g) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const embedded = () => [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  if (g.every((x) => x === 0)) return true; // ::
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true; // ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return privateV4(embedded()); // IPv4-mapped
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true; // IPv4-compatible, deprecated
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return privateV4(embedded()); // NAT64
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7, AWS's fd00:ec2::254 included
  if ((g0 & 0xff00) === 0xff00) return true; // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x2002) return privateV4([g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff]); // 6to4 wraps a v4 address
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard-only
  return false;
}

/** The host check with its resolver, memoised per run so a page's hundred subrequests ask once per host. */
export class PrivateHostCheck {
  private readonly memo = new Map<string, Promise<HostVerdict>>();

  constructor(private readonly resolve: Resolver) {}

  check(host: string): Promise<HostVerdict> {
    const h = host.toLowerCase().replace(/\.$/, '');
    let v = this.memo.get(h);
    if (!v) {
      v = this.decide(h);
      this.memo.set(h, v);
    }
    return v;
  }

  private async decide(h: string): Promise<HostVerdict> {
    if (isCofferdamHost(h)) return 'cofferdam_host';
    if (v4Parts(h) || h.includes(':')) return 'private_host'; // an IP literal never passes (C3.9)
    let ips: string[];
    try {
      ips = await this.resolve(h);
    } catch {
      return 'private_host';
    }
    if (ips.length === 0) return 'private_host';
    return ips.some(isPrivateAddress) ? 'private_host' : 'ok';
  }
}

/**
 * A resolver over DNS-over-HTTPS JSON (`application/dns-json`, Cloudflare's 1.1.1.1), A and AAAA together. Not used
 * while `COMPUTER_USE` is off; `fetchFn` is injectable so the tests never reach the network.
 */
export function dohResolver(fetchFn: typeof fetch, endpoint = 'https://cloudflare-dns.com/dns-query', timeoutMs = 3_000): Resolver {
  const ask = async (host: string, type: 'A' | 'AAAA'): Promise<string[]> => {
    const res = await fetchFn(`${endpoint}?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error('doh_failed');
    const body = (await res.json()) as { Status?: number; Answer?: { type?: number; data?: string }[] };
    if (body.Status !== 0 && body.Status !== 3) throw new Error('doh_failed');
    const want = type === 'A' ? 1 : 28;
    return (body.Answer ?? []).filter((a) => a.type === want && typeof a.data === 'string').map((a) => a.data!);
  };
  return async (host) => {
    const [a, aaaa] = await Promise.all([ask(host, 'A'), ask(host, 'AAAA')]);
    return [...a, ...aaaa];
  };
}
