/**
 * Shared SSRF protection for every outbound request made to a user-supplied URL
 * (monitored targets, the public instant scanner and notification webhooks).
 *
 * Layers:
 *   1. Syntax check     - only http/https, no localhost, no non-public IP literals.
 *   2. safeLookup       - DNS lookup used for every connection (including each
 *                         redirect hop); rejects any hostname that resolves to a
 *                         non-public address (DNS-rebinding guard).
 *   3. guardRedirect    - axios `beforeRedirect` hook; rejects non-HTTP(S) schemes
 *                         and non-public IP literals before a redirect is followed.
 *
 * Node does not call a custom `lookup` for IP-literal hosts, so layers 1 and 3 are
 * what stop literal addresses such as http://169.254.169.254 or http://[::1].
 *
 * ALLOW_LOCAL_TARGETS=true relaxes the checks for monitored targets only, and only
 * when NODE_ENV is not "production". It never applies to webhooks or the public scanner.
 */
const dns = require('node:dns').promises;
const net = require('node:net');

const DISALLOWED_MSG = 'Invalid or disallowed URL';
const DISALLOWED_CODE = 'ERR_DISALLOWED_TARGET';

// Non-public IPv4 ranges: "this network", private, CGNAT, loopback, link-local
// (incl. cloud metadata 169.254.169.254), IETF/documentation/benchmark, multicast, reserved.
const blockedIpv4 = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([subnet, prefix]) => blockedIpv4.addSubnet(subnet, prefix, 'ipv4'));

// IPv6 is allow-listed: only global unicast (2000::/3) is public. This rejects ::, ::1,
// fc00::/7, fe80::/10, ff00::/8 and IPv4-mapped/compatible forms such as ::ffff:127.0.0.1.
const globalIpv6 = new net.BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
// Non-public ranges inside 2000::/3: IETF protocol assignments, documentation,
// 6to4, NAT64 and the 3fff::/20 documentation block.
const blockedIpv6 = new net.BlockList();
[
  ['2000::', 20], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['3fff::', 20], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
].forEach(([subnet, prefix]) => blockedIpv6.addSubnet(subnet, prefix, 'ipv6'));

/** Strip IPv6 brackets and a trailing root dot, lowercase. */
const normalizeHostname = (hostname) => String(hostname || '')
  .toLowerCase()
  .replace(/^\[|\]$/g, '')
  .replace(/\.$/, '');

/** True only for a public, globally routable IP address. Non-IP input returns false. */
const isPublicAddress = (address) => {
  try {
    const family = net.isIP(address);
    if (family === 4) return !blockedIpv4.check(address, 'ipv4');
    if (family === 6) return globalIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6');
  } catch {
    // Malformed input (e.g. an IPv6 zone id) is never treated as public.
  }
  return false;
};

const isBlockedIp = (ip) => !isPublicAddress(ip);

/** True for an empty host, localhost / *.localhost, or a non-public IP literal. */
const isBlockedHostname = (hostname) => {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIP(host)) return !isPublicAddress(host);
  return false;
};

/**
 * Local/private targets are allowed only when ALLOW_LOCAL_TARGETS=true AND the process
 * is not running in production. Read at call time so tests and restarts pick it up.
 */
const allowLocalTargets = () => (
  String(process.env.ALLOW_LOCAL_TARGETS || '').trim().toLowerCase() === 'true'
  && process.env.NODE_ENV !== 'production'
);

const disallowedError = () => {
  const err = new Error(DISALLOWED_MSG);
  err.code = DISALLOWED_CODE;
  return err;
};

/** The guard error may be wrapped (axios -> follow-redirects -> guard), so walk the cause chain. */
const isDisallowedError = (err) => {
  for (let current = err, depth = 0; current && depth < 5; current = current.cause, depth += 1) {
    if (current.code === DISALLOWED_CODE) return true;
  }
  return false;
};

/**
 * Validate a URL string or URL object. Returns { valid: true, url } or { valid: false, error }.
 * Synchronous: checks scheme, hostname and IP literals only (DNS is enforced by safeLookup).
 */
const checkUrlSafety = (input, { allowLocal = false } = {}) => {
  let url;
  try {
    url = input instanceof URL ? input : new URL(String(input || '').trim());
  } catch {
    return { valid: false, error: DISALLOWED_MSG };
  }
  if (!['http:', 'https:'].includes(url.protocol)) return { valid: false, error: DISALLOWED_MSG };
  if (!allowLocal && isBlockedHostname(url.hostname)) return { valid: false, error: DISALLOWED_MSG };
  return { valid: true, url };
};

/**
 * Build a DNS lookup for axios/http `lookup` that rejects hostnames resolving to any
 * non-public address. Used for every connection, including each redirect hop.
 */
const createSafeLookup = ({ allowLocal = false } = {}) => async (hostname, options = {}) => {
  const addresses = await dns.lookup(hostname, { ...options, all: true });
  if (addresses.length === 0) throw disallowedError();
  if (!allowLocal && addresses.some((entry) => isBlockedIp(entry.address))) {
    throw disallowedError();
  }
  return addresses;
};

/** Build an axios `beforeRedirect` hook that blocks non-HTTP(S) schemes and non-public IP literals. */
const createRedirectGuard = ({ allowLocal = false } = {}) => (options) => {
  if (!['http:', 'https:'].includes(options.protocol)) throw disallowedError();
  if (!allowLocal && isBlockedHostname(options.hostname)) throw disallowedError();
};

/** Strict defaults (no local exemption). */
const safeLookup = createSafeLookup();
const guardRedirect = createRedirectGuard();

module.exports = {
  DISALLOWED_MSG,
  DISALLOWED_CODE,
  normalizeHostname,
  isPublicAddress,
  isBlockedIp,
  isBlockedHostname,
  allowLocalTargets,
  disallowedError,
  isDisallowedError,
  checkUrlSafety,
  createSafeLookup,
  createRedirectGuard,
  safeLookup,
  guardRedirect,
};
