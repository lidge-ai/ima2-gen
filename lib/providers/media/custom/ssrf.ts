import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { CustomByokValidationError } from "./types.js";

export interface DnsAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsAddress[]>;

export interface SsrfPolicyOptions {
  allowPrivateNetwork?: boolean | undefined;
  dnsLookup?: DnsLookupFn | undefined;
}

const CLOUD_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
]);

const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  "transfer-encoding",
]);

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const MAX_CUSTOM_HEADERS = 20;
const MAX_HEADER_VALUE_CHARS = 4096;

const metadataIPv4 = new BlockList();
metadataIPv4.addSubnet("169.254.0.0", 16, "ipv4");
metadataIPv4.addAddress("100.100.100.200", "ipv4");

const metadataIPv6 = new BlockList();
metadataIPv6.addSubnet("fe80::", 10, "ipv6");
metadataIPv6.addAddress("fd00:ec2::254", "ipv6");

const privateIPv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  privateIPv4.addSubnet(network, prefix, "ipv4");
}

const mappedIPv6 = new BlockList();
mappedIPv6.addSubnet("::ffff:0:0", 96, "ipv6");

const nat64IPv6 = new BlockList();
nat64IPv6.addSubnet("64:ff9b::", 96, "ipv6");

const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

const deniedGlobalIPv6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  deniedGlobalIPv6.addSubnet(network, prefix, "ipv6");
}

function expandIpv6Words(address: string): number[] | null {
  const lower = address.toLowerCase();
  const lastColon = lower.lastIndexOf(":");
  let normalized = lower;
  if (lastColon !== -1 && lower.slice(lastColon + 1).includes(".")) {
    const octets = lower.slice(lastColon + 1).split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${lower.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  const words = groups.map((g) => Number.parseInt(g, 16));
  return words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null;
}

function embeddedIpv4FromIpv6(address: string): string | null {
  if (!mappedIPv6.check(address, "ipv6") && !nat64IPv6.check(address, "ipv6")) return null;
  const words = expandIpv6Words(address);
  if (!words || words.length !== 8) return null;
  const hi = words[6]!;
  const lo = words[7]!;
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isCloudMetadataIp(address: string, family: number): boolean {
  if (family === 4) return metadataIPv4.check(address, "ipv4");
  if (family !== 6) return true;
  if (metadataIPv6.check(address, "ipv6")) return true;
  const embedded = embeddedIpv4FromIpv6(address);
  return embedded !== null && metadataIPv4.check(embedded, "ipv4");
}

export function isPrivateOrNonPublicIp(address: string, family: number): boolean {
  if (family === 4) return privateIPv4.check(address, "ipv4");
  if (family !== 6) return true;
  const embedded = embeddedIpv4FromIpv6(address);
  if (embedded !== null) return privateIPv4.check(embedded, "ipv4");
  return !globalIPv6.check(address, "ipv6") || deniedGlobalIPv6.check(address, "ipv6");
}

function normalizeHost(rawHostname: string): string {
  return rawHostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}

function isLocalhostName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost");
}

async function resolveHostAddresses(host: string, dnsLookup?: DnsLookupFn): Promise<readonly DnsAddress[]> {
  const ipFamily = isIP(host);
  if (ipFamily === 4 || ipFamily === 6) return [{ address: host, family: ipFamily }];
  try {
    const fn = dnsLookup ?? ((h: string) => lookup(h, { all: true }));
    return await fn(host);
  } catch {
    throw new CustomByokValidationError("SSRF_DNS_FAILED", `Could not resolve hostname: ${host}`);
  }
}

function checkResolvedAddresses(
  addresses: readonly DnsAddress[],
  protocol: string,
  allowPrivateNetwork: boolean,
): void {
  if (addresses.length === 0) {
    throw new CustomByokValidationError("SSRF_DNS_FAILED", "Hostname resolved to no IP addresses");
  }
  for (const entry of addresses) {
    if ((entry.family !== 4 && entry.family !== 6) || entry.address.includes("%") || isIP(entry.address) !== entry.family) {
      throw new CustomByokValidationError("SSRF_BLOCKED", "Resolved address is invalid");
    }
    if (isCloudMetadataIp(entry.address, entry.family)) {
      throw new CustomByokValidationError("SSRF_METADATA_BLOCKED", "Cloud metadata endpoints are unconditionally blocked");
    }
    const isPrivate = isPrivateOrNonPublicIp(entry.address, entry.family);
    if (protocol === "http:" && !isPrivate) {
      throw new CustomByokValidationError("INSECURE_URL", "Plain http: is only allowed for loopback or private network hosts");
    }
    if (!allowPrivateNetwork && isPrivate) {
      throw new CustomByokValidationError("SSRF_PRIVATE_BLOCKED", "Private or loopback destinations require allowPrivateNetwork");
    }
  }
}

async function validateDestinationUrl(
  rawUrl: string,
  options: SsrfPolicyOptions & { allowQueryOrHash: boolean },
): Promise<URL> {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new CustomByokValidationError("INVALID_URL", "URL is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CustomByokValidationError("INVALID_URL", "URL is malformed");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CustomByokValidationError("INVALID_URL", `Unsupported protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new CustomByokValidationError("INVALID_URL", "Embedded credentials in URL are not allowed");
  }
  if (!options.allowQueryOrHash && (parsed.search || parsed.hash)) {
    throw new CustomByokValidationError("INVALID_URL", "Base URL must not contain query strings or fragments");
  }
  const allowPrivate = options.allowPrivateNetwork === true;
  const host = normalizeHost(parsed.hostname);
  if (!host || host.includes("%")) {
    throw new CustomByokValidationError("INVALID_URL", "URL hostname is invalid");
  }
  if (CLOUD_METADATA_HOSTS.has(host)) {
    throw new CustomByokValidationError("SSRF_METADATA_BLOCKED", "Cloud metadata hosts are unconditionally blocked");
  }
  const literalFamily = isIP(host);
  if ((literalFamily === 4 || literalFamily === 6) && isCloudMetadataIp(host, literalFamily)) {
    throw new CustomByokValidationError("SSRF_METADATA_BLOCKED", "Cloud metadata endpoints are unconditionally blocked");
  }
  if (parsed.protocol === "http:" && !allowPrivate) {
    throw new CustomByokValidationError("INSECURE_URL", "Remote endpoints must use https:");
  }
  if (!allowPrivate && isLocalhostName(host)) {
    throw new CustomByokValidationError("SSRF_PRIVATE_BLOCKED", "Localhost destinations require allowPrivateNetwork");
  }
  const addresses = await resolveHostAddresses(host, options.dnsLookup);
  checkResolvedAddresses(addresses, parsed.protocol, allowPrivate);
  return parsed;
}

export async function validateCustomBaseUrl(rawUrl: string, options: SsrfPolicyOptions = {}): Promise<string> {
  const parsed = await validateDestinationUrl(rawUrl, { ...options, allowQueryOrHash: false });
  return parsed.toString().replace(/\/+$/, "");
}

export async function validateCustomOutputUrl(rawUrl: string, options: SsrfPolicyOptions = {}): Promise<string> {
  const parsed = await validateDestinationUrl(rawUrl, { ...options, allowQueryOrHash: true });
  return parsed.toString();
}

export async function assertNotCloudMetadataUrl(
  rawUrl: string,
  options: { dnsLookup?: DnsLookupFn | undefined; skipDns?: boolean | undefined } = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CustomByokValidationError("INVALID_URL", "URL is malformed");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CustomByokValidationError("INVALID_URL", `Unsupported protocol: ${parsed.protocol}`);
  }
  const host = normalizeHost(parsed.hostname);
  if (!host || host.includes("%")) {
    throw new CustomByokValidationError("INVALID_URL", "URL hostname is invalid");
  }
  if (CLOUD_METADATA_HOSTS.has(host)) {
    throw new CustomByokValidationError("SSRF_METADATA_BLOCKED", "Cloud metadata hosts are unconditionally blocked");
  }
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isCloudMetadataIp(host, literalFamily)) {
      throw new CustomByokValidationError("SSRF_METADATA_BLOCKED", "Cloud metadata endpoints are unconditionally blocked");
    }
    return parsed;
  }
  if (options.skipDns) return parsed;
  const addresses = await resolveHostAddresses(host, options.dnsLookup);
  for (const entry of addresses) {
    if ((entry.family !== 4 && entry.family !== 6) || entry.address.includes("%") || isIP(entry.address) !== entry.family) {
      throw new CustomByokValidationError("SSRF_BLOCKED", "Resolved address is invalid");
    }
    if (isCloudMetadataIp(entry.address, entry.family)) {
      throw new CustomByokValidationError("SSRF_METADATA_BLOCKED", "Cloud metadata endpoints are unconditionally blocked");
    }
  }
  return parsed;
}

export function createNoRedirectFetch(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const res = await baseFetch(input, { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new CustomByokValidationError("REDIRECT_BLOCKED", "HTTP redirects are blocked for custom providers", 502);
    }
    return res;
  }) as typeof fetch;
}

export function validateCustomHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new CustomByokValidationError("INVALID_HEADERS", "headers must be an object");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_HEADERS) {
    throw new CustomByokValidationError("INVALID_HEADERS", `Too many custom headers (max ${MAX_CUSTOM_HEADERS})`);
  }
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (/[\r\n\0]/.test(name) || !HEADER_NAME_RE.test(name)) {
      throw new CustomByokValidationError("INVALID_HEADERS", `Invalid header name: ${name.slice(0, 40)}`);
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new CustomByokValidationError("FORBIDDEN_HEADER", `Header "${name}" is forbidden`);
    }
    if (typeof value !== "string" || value.length > MAX_HEADER_VALUE_CHARS || /[\r\n\0]/.test(value)) {
      throw new CustomByokValidationError("INVALID_HEADERS", `Invalid header value for "${name}"`);
    }
    out[name] = value;
  }
  return out;
}
