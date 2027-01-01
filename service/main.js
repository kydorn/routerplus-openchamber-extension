import http from 'node:http';
import { pathToFileURL } from 'node:url';

const QUOTA_PATH = '/quota';
const DEFAULT_API_BASE = 'https://api.routerplus.com';
const USAGE_PATH = '/v1/usage/t3code';
const PROVIDER_IDS = ['routerplus', 'routerplus-pass'];
const ERROR_MAX = 2000;
const LABEL_MAX = 128;
const NAME_MAX = 128;
const REQUEST_TIMEOUT_MS = 10_000;

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

const timestamp = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER ? Math.trunc(ms) : null;
};

const percent = (value) => (
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
);

const failure = (configured, error) => ({
  ok: false,
  configured,
  error: String(error).slice(0, ERROR_MAX),
  usage: null,
});

// RouterPlus's T3 Code quota source names its limits by id. Keep the names
// OpenChamber already knows for the common rows and fall back to a usable
// snake_case key for anything new.
const WINDOW_KEYS = {
  pass: 'monthly',
  'pass-first-day': 'pass_first_day',
  'key-limit': 'key_limit',
  'key-monthly-cap': 'key_monthly_cap',
  'org-monthly-cap': 'org_monthly_cap',
  credit: 'credit',
};

const windowKey = (id) => {
  if (Object.hasOwn(WINDOW_KEYS, id)) return WINDOW_KEYS[id];
  const key = String(id).replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, NAME_MAX);
  return key || null;
};

/** Map the RouterPlus Pass quota answer into OpenChamber's usage.read result. */
export function toQuotaUsage(payload, { now = Date.now() } = {}) {
  if (!isRecord(payload)) return failure(true, 'RouterPlus answered with an unexpected shape.');

  const accounts = Array.isArray(payload.accounts) ? payload.accounts.filter(isRecord) : [];
  const account = accounts.find((entry) => Array.isArray(entry.windows) && entry.windows.length > 0) ?? null;
  if (account === null) return failure(true, 'RouterPlus did not return any usage limits for this key.');

  const windows = {};
  let hasPass = false;
  for (const row of account.windows) {
    if (!isRecord(row)) continue;
    const id = text(row.id);
    const key = id === null ? null : windowKey(id);
    if (key === null || Object.hasOwn(windows, key)) continue;

    const usedPercent = percent(row.usedPercent);
    const label = text(row.label);
    if (usedPercent === null && label === null) continue;

    const resetAt = timestamp(row.resetsAt);
    // The first-day cap only applies for the first 24 hours of a pass. Hide
    // it once its reset time has passed, even if RouterPlus still lists it.
    if (id === 'pass-first-day' && resetAt !== null && resetAt <= now) continue;

    const entry = { usedPercent };
    if (resetAt !== null) entry.resetAt = resetAt;
    if (usedPercent === null) entry.valueLabel = (label ?? '').slice(0, LABEL_MAX);
    windows[key] = entry;
    if (id === 'pass') hasPass = true;
  }

  if (Object.keys(windows).length === 0) {
    return failure(true, 'RouterPlus did not report any usable usage limits.');
  }

  return {
    ok: true,
    configured: true,
    planLabel: hasPass ? 'RouterPlus Pass' : 'RouterPlus',
    usage: { windows },
  };
}

const bearerOf = (credential) => {
  if (!isRecord(credential)) return '';
  if (credential.type === 'api' && typeof credential.key === 'string') return credential.key.trim();
  if (credential.type === 'oauth' && typeof credential.access === 'string') return credential.access.trim();
  return '';
};

const errorDetail = async (response) => {
  try {
    const body = await response.json();
    const message = isRecord(body)
      ? (isRecord(body.error) ? body.error.message : body.error)
      : null;
    return typeof message === 'string' && message.trim()
      ? `: ${message.trim().slice(0, 200)}`
      : '';
  } catch {
    return '';
  }
};

export async function readUsage(credential, {
  fetchImpl = fetch,
  apiBase = DEFAULT_API_BASE,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (!credential) return failure(false, 'Not configured');

  const bearer = bearerOf(credential);
  if (!bearer) return failure(true, 'OpenCode has no usable RouterPlus API key for usage.');

  let response;
  try {
    response = await fetchImpl(`${apiBase.replace(/\/+$/, '')}${USAGE_PATH}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure(true, `RouterPlus did not answer: ${message}. Check the network and refresh.`);
  }

  if (!response.ok) {
    const detail = await errorDetail(response);
    if (response.status === 401 || response.status === 403) {
      return failure(true, `RouterPlus refused the API key${detail}. Use a valid RouterPlus API key for the routerplus provider.`);
    }
    return failure(true, `RouterPlus answered ${response.status}${detail}.`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return failure(true, 'RouterPlus answered with something other than JSON.');
  }
  return toQuotaUsage(payload);
}

export function parseQuotaRequest(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { v, requestId, method, provider, input } = parsed;
  if (v !== 1 || method !== 'usage.read') return null;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  if (typeof provider !== 'string' || provider.length === 0) return null;
  if (!isRecord(input) || !isRecord(input.credentials)) return null;
  if (Object.values(input.credentials).some((credential) => !isRecord(credential))) return null;
  return { v, requestId, method, provider, input: { credentials: input.credentials } };
}

const send = (res, status, body) => {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(body));
};

const readBody = (req) => new Promise((resolve, reject) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => resolve(body));
  req.on('error', reject);
});

export function createQuotaServer({ token, apiBase = DEFAULT_API_BASE, fetchImpl = fetch, timeoutMs } = {}) {
  if (typeof token !== 'string' || token.length === 0) throw new Error('A service token is required.');

  return http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(res, 401, { error: 'unauthorized' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      send(res, 200, { ok: true });
      return;
    }
    if (req.method !== 'POST' || url.pathname !== QUOTA_PATH) {
      send(res, 404, { error: 'not-found' });
      return;
    }

    readBody(req).then(async (body) => {
      const request = parseQuotaRequest(body);
      if (!request) {
        send(res, 400, { error: 'not a usage call this service understands' });
        return;
      }
      const credential = PROVIDER_IDS
        .map((id) => request.input.credentials[id])
        .find((entry) => entry !== undefined);
      const data = await readUsage(credential, {
        fetchImpl,
        apiBase,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      send(res, 200, { ok: true, data });
    }).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'could not read the request' });
      else res.end();
    });
  });
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
const envPort = process.env.OPENCHAMBER_SERVICE_PORT;
const envToken = process.env.OPENCHAMBER_SERVICE_TOKEN;

if (isMain || envPort !== undefined || envToken !== undefined) {
  const port = Number(envPort);
  const token = envToken ?? '';
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || token.length === 0) {
    console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
    process.exit(1);
  }
  const server = createQuotaServer({
    token,
    apiBase: process.env.ROUTERPLUS_API_BASE || DEFAULT_API_BASE,
  });
  server.on('error', () => process.exit(1));
  server.listen(port, '127.0.0.1');
}
