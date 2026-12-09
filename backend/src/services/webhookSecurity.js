const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const blockedIpv4 = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([subnet, prefix]) => blockedIpv4.addSubnet(subnet, prefix, 'ipv4'));

const globalIpv6 = new net.BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
const blockedIpv6 = new net.BlockList();
[
  ['2000::', 20], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['3fff::', 20], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
].forEach(([subnet, prefix]) => blockedIpv6.addSubnet(subnet, prefix, 'ipv6'));

const isPublicAddress = (address) => {
  const family = net.isIP(address);
  if (family === 4) return !blockedIpv4.check(address, 'ipv4');
  if (family === 6) return globalIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6');
  return false;
};

const validateWebhookUrl = (value, { field = 'webhookUrl', slack = false } = {}) => {
  if (typeof value !== 'string' || !value.trim()) return `${field} is required`;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return `${field} must be a valid HTTP(S) URL`;
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash || url.port === '0') {
    return `${field} must be a valid HTTP(S) URL without credentials or a fragment`;
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (hostname === 'localhost' || /\.(localhost|local|internal|home|lan|test|invalid|onion)$/.test(hostname)) {
    return `${field} must use a public hostname`;
  }
  if (net.isIP(hostname) && !isPublicAddress(hostname)) return `${field} must use a public hostname`;

  if (slack && (url.protocol !== 'https:' || hostname !== 'hooks.slack.com' || (url.port && url.port !== '443') || !/^\/services\/[^/]+\/[^/]+\/[^/]+\/?$/.test(url.pathname))) {
    return 'slackWebhook must be a valid HTTPS Slack incoming webhook URL';
  }
  return null;
};

const resolvePublicAddress = async (hostname) => {
  hostname = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error('Webhook host must resolve to a public IP address.');
    return { address: hostname, family: net.isIP(hostname) };
  }

  let timeoutId;
  try {
    const addresses = await Promise.race([
      dns.lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error('DNS lookup timed out.')), 5000); }),
    ]);
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      throw new Error('Webhook host must resolve only to public IP addresses.');
    }
    return addresses[0];
  } catch {
    throw new Error('Webhook host could not be resolved safely to a public IP address.');
  } finally {
    clearTimeout(timeoutId);
  }
};

const postJsonSafely = async (rawUrl, payload, options = {}) => {
  const validationError = validateWebhookUrl(rawUrl, options);
  if (validationError) throw new Error(validationError);
  const url = new URL(rawUrl.trim());
  const address = await resolvePublicAddress(url.hostname);
  const transport = url.protocol === 'https:' ? https : http;
  const body = Buffer.from(payload);

  await new Promise((resolve, reject) => {
    const request = transport.request(url, {
      agent: false,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      timeout: 10000,
      lookup: (_hostname, options, callback) => {
        if (options && options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
    }, (response) => {
      response.resume();
      response.on('aborted', () => reject(new Error('Notification endpoint closed the response early.')));
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode >= 200 && response.statusCode < 300) resolve();
        else reject(new Error(`Notification endpoint returned HTTP ${response.statusCode || 'unknown'}`));
      });
    });
    request.on('timeout', () => request.destroy(new Error('Notification endpoint timed out.')));
    request.on('error', reject);
    request.end(body);
  });
};

module.exports = { validateWebhookUrl, postJsonSafely };
