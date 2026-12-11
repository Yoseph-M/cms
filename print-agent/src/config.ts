import * as dotenv from 'dotenv';
import * as path from 'path';
import { isIP } from 'node:net';

// Load .env from the agent root directory
dotenv.config({ path: path.join(__dirname, '..', '.env') });

export interface AgentConfig {
  cmsApiUrl: string;
  agentToken: string;
  agentName: string;
  station: string; // Single station assignment
  logLevel: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  reconnectDelayMs: number;
  maxReconnectDelayMs: number;
  version: string;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const version = isIP(host);
  if (version === 4) {
    const [first, second] = host.split('.').map(Number);
    return first === 10
      || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168)
      || first === 127
      || (first === 169 && second === 254);
  }
  if (version === 6) {
    if (host === '::1') return true;
    const firstHextet = Number.parseInt(host.split(':')[0] || '0', 16);
    return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
  }
  return false;
}

function validateConfig(): AgentConfig {
  const cmsApiUrl = process.env.CMS_API_URL;
  const agentToken = process.env.AGENT_TOKEN;
  const agentName = process.env.AGENT_NAME || 'Unknown Agent';
  const station = process.env.STATION || 'kitchen';
  const logLevel = process.env.LOG_LEVEL || 'info';
  const configuredPollInterval = parseInt(process.env.POLL_INTERVAL_MS || '5000', 10);
  const pollIntervalMs = Number.isFinite(configuredPollInterval) && configuredPollInterval > 0
    ? configuredPollInterval
    : 5000;
  const heartbeatIntervalMs = parseInt(process.env.HEARTBEAT_INTERVAL_MS || '30000', 10);
  const reconnectDelayMs = parseInt(process.env.RECONNECT_DELAY_MS || '5000', 10);
  const maxReconnectDelayMs = parseInt(process.env.MAX_RECONNECT_DELAY_MS || '60000', 10);

  if (!cmsApiUrl) {
    throw new Error('CMS_API_URL is required in .env file');
  }

  let parsedCmsUrl: URL;
  try {
    parsedCmsUrl = new URL(cmsApiUrl);
  } catch {
    throw new Error('CMS_API_URL must be a valid absolute http:// or https:// URL.');
  }
  if (parsedCmsUrl.protocol !== 'http:' && parsedCmsUrl.protocol !== 'https:') {
    throw new Error('CMS_API_URL must use http:// or https://.');
  }
  if (
    parsedCmsUrl.protocol === 'http:'
    && process.env.ALLOW_INSECURE_HTTP?.trim().toLowerCase() !== 'true'
    && !isPrivateOrLocalHost(parsedCmsUrl.hostname)
  ) {
    const message = `Refusing insecure CMS_API_URL host "${parsedCmsUrl.hostname}". Use HTTPS or set ALLOW_INSECURE_HTTP=true only for a trusted private network.`;
    console.error(`[print-agent] Configuration error: ${message}`);
    throw new Error(message);
  }

  if (!agentToken) {
    throw new Error('AGENT_TOKEN is required in .env file. Register this agent in CMS Owner dashboard first.');
  }

  // Get version from package.json
  const packageJson = require('../package.json');
  const version = packageJson.version || '1.0.0';

  return {
    cmsApiUrl,
    agentToken,
    agentName,
    station: station.toLowerCase(),
    logLevel,
    pollIntervalMs,
    heartbeatIntervalMs,
    reconnectDelayMs,
    maxReconnectDelayMs,
    version,
  };
}

export const config = validateConfig();
