import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import http from 'node:http';

import { parseManifestJson, quotaProviderSchemasV1 as schemas } from '@openchamber/sdk/schemas';

import { createQuotaServer, readUsage, toQuotaUsage } from '../service/main.js';

const RESET_MONTH = '2027-02-01T00:00:00.000Z';
const RESET_WINDOW = '2027-01-01T18:00:00.000Z';

const passUsage = {
  version: 1,
  accounts: [
    {
      id: 'routerplus',
      label: 'RouterPlus (laptop)',
      providerInstanceId: 'claudeAgent_routerplus',
      windows: [
        { id: 'pass', kind: 'other', label: 'RouterPlus Pass, $47.50 of $125 used', usedPercent: 38, resetsAt: RESET_MONTH },
        { id: 'pass-first-day', kind: 'other', label: 'First day, $12.50 of $25 used', usedPercent: 50, resetsAt: RESET_WINDOW },
        { id: 'key-limit', kind: 'other', label: 'Key daily limit, $5.80 left', usedPercent: 42, resetsAt: RESET_WINDOW },
        { id: 'credit', kind: 'other', label: 'Credit, $25 left', usedPercent: 50 },
      ],
    },
  ],
};

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});

const close = (server) => new Promise((resolve) => server.close(() => resolve()));

const startUpstream = async (handler) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    handler(req, res);
  });
  const port = await listen(server);
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => close(server),
  };
};

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

describe('RouterPlus Pass usage mapping', () => {
  test('maps the pass allowance and the reported limits into usage.read windows', () => {
    const result = toQuotaUsage(passUsage, { now: Date.parse('2027-01-01T12:00:00.000Z') });
    expect(result.planLabel).toBe('RouterPlus Pass');
    expect(Object.keys(result.usage.windows)).toEqual(['monthly', 'First day limit', 'key_limit', 'credit']);
    expect(result.usage.windows.monthly).toEqual({ usedPercent: 38, resetAt: Date.parse(RESET_MONTH) });
    expect(result.usage.windows['First day limit']).toEqual({ usedPercent: 50, resetAt: Date.parse(RESET_WINDOW) });
    expect(result.usage.windows.key_limit).toEqual({ usedPercent: 42, resetAt: Date.parse(RESET_WINDOW) });
    expect(result.usage.windows.credit).toEqual({ usedPercent: 50 });
    expect(schemas.data['usage.read'].parse(result)).toEqual(result);
  });

  test('drops the first-day cap once its reset time has passed', () => {
    const expired = toQuotaUsage(passUsage, { now: Date.parse('2027-01-01T18:00:00.000Z') });
    expect(Object.keys(expired.usage.windows)).toEqual(['monthly', 'key_limit', 'credit']);

    const stillOpen = toQuotaUsage(passUsage, { now: Date.parse('2027-01-01T17:59:59.000Z') });
    expect(Object.keys(stillOpen.usage.windows)).toEqual(['monthly', 'First day limit', 'key_limit', 'credit']);

    const onlyExpired = toQuotaUsage({
      accounts: [{ windows: [{ id: 'pass-first-day', usedPercent: 20, resetsAt: RESET_WINDOW }] }],
    }, { now: Date.parse('2027-01-02T00:00:00.000Z') });
    expect(onlyExpired).toMatchObject({ ok: false, configured: true, usage: null });
  });

  test('keeps spend caps and unknown window ids as readable rows, clamping percentages', () => {
    const result = toQuotaUsage({
      accounts: [{
        windows: [
          { id: 'key-monthly-cap', label: 'Key cap', usedPercent: 12.5, resetsAt: RESET_MONTH },
          { id: 'org-monthly-cap', label: 'Org cap', usedPercent: 101, resetsAt: RESET_MONTH },
          { id: 'guardrail-budget', label: 'Guardrail', usedPercent: -5 },
          { id: 'mystery.limit', label: 'New limit', usedPercent: 'not a number', resetsAt: 'not a date' },
        ],
      }],
    });
    expect(result.ok).toBe(true);
    expect(result.planLabel).toBe('RouterPlus');
    expect(result.usage.windows['Key monthly cap']).toEqual({ usedPercent: 12.5, resetAt: Date.parse(RESET_MONTH) });
    expect(result.usage.windows.org_monthly_cap).toEqual({ usedPercent: 100, resetAt: Date.parse(RESET_MONTH) });
    expect(result.usage.windows.guardrail_budget).toEqual({ usedPercent: 0 });
    expect(result.usage.windows.mystery_limit).toEqual({ usedPercent: null, valueLabel: 'New limit' });
    expect(schemas.data['usage.read'].parse(result)).toEqual(result);
  });

  test('keeps the pass month and the per-key monthly cap as separate rows', () => {
    const result = toQuotaUsage({
      accounts: [{
        windows: [
          { id: 'pass', usedPercent: 38, resetsAt: RESET_MONTH },
          { id: 'key-monthly-cap', usedPercent: 80, resetsAt: RESET_MONTH },
        ],
      }],
    });
    expect(result.usage.windows.monthly).toEqual({ usedPercent: 38, resetAt: Date.parse(RESET_MONTH) });
    expect(result.usage.windows['Key monthly cap']).toEqual({ usedPercent: 80, resetAt: Date.parse(RESET_MONTH) });
    expect(result.planLabel).toBe('RouterPlus Pass');
  });

  test('duplicate window ids keep the first row and unusable rows are dropped', () => {
    const result = toQuotaUsage({
      accounts: [{
        windows: [
          { id: 'pass', usedPercent: 10, resetsAt: RESET_MONTH },
          { id: 'pass', usedPercent: 90 },
          { id: 'key-limit', usedPercent: null },
          { id: 'credit' },
          { id: '', usedPercent: 5 },
        ],
      }],
    });
    expect(Object.keys(result.usage.windows)).toEqual(['monthly']);
    expect(result.usage.windows.monthly.usedPercent).toBe(10);
  });

  test('picks the first account that reports windows and ignores malformed accounts', () => {
    const result = toQuotaUsage({
      accounts: [null, 'junk', { windows: [] }, { windows: [{ id: 'pass', usedPercent: 7 }] }],
    });
    expect(result.ok).toBe(true);
    expect(result.usage.windows.monthly.usedPercent).toBe(7);
  });

  test('missing or unusable payloads are reported, never zero-filled', () => {
    for (const payload of [
      null,
      {},
      { accounts: [] },
      { accounts: [{ windows: [] }] },
      { accounts: [{ windows: [{ id: 'pass' }] }] },
      { accounts: 'nope' },
    ]) {
      const result = toQuotaUsage(payload);
      expect(result).toMatchObject({ ok: false, configured: true, usage: null });
      expect(result.error.length).toBeGreaterThan(0);
      expect(schemas.data['usage.read'].parse(result)).toEqual(result);
    }
  });
});

describe('quota service over HTTP', () => {
  let reply = { status: 200, body: passUsage };
  let upstream;

  beforeAll(async () => {
    upstream = await startUpstream((req, res) => {
      if (req.method !== 'GET' || req.url !== '/v1/usage/t3code') {
        json(res, 404, { error: 'not found' });
        return;
      }
      if (reply.body instanceof Error) {
        req.socket.destroy();
        return;
      }
      json(res, reply.status, reply.body);
    });
  });

  afterAll(async () => {
    await upstream?.close();
  });

  const withService = async (run) => {
    const token = 'service-token';
    const server = createQuotaServer({ token, apiBase: upstream.base });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    const read = async (credentials, overrides = {}) => {
      const response = await fetch(`${origin}/quota`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          requestId: 'req-1',
          method: 'usage.read',
          provider: 'ext-routerplus-pass',
          input: { credentials },
          ...overrides,
        }),
      });
      return response;
    };
    try {
      await run({ origin, token, read });
    } finally {
      await close(server);
    }
  };

  const readResult = async (read, credentials) => {
    const response = await read(credentials);
    expect(response.status).toBe(200);
    const envelope = schemas.envelope.parse(await response.json());
    if (!envelope.ok) throw new Error(envelope.error.message);
    return schemas.data['usage.read'].parse(envelope.data);
  };

  test('reads /v1/usage/t3code with the OpenCode key and answers in the host schema', async () => {
    reply = { status: 200, body: passUsage };
    const before = upstream.requests.length;
    await withService(async ({ read }) => {
      const result = await readResult(read, { 'routerplus-pass': { type: 'api', key: 'tm_vk_pass' } });
      expect(result).toMatchObject({ ok: true, configured: true, planLabel: 'RouterPlus Pass' });
      expect(result.usage.windows.monthly.usedPercent).toBe(38);
      expect(result.usage.windows.credit.usedPercent).toBe(50);

      const oauth = await readResult(read, {
        'routerplus-pass': { type: 'oauth', access: 'oauth-access', refresh: 'r', expires: Date.now() + 60_000 },
      });
      expect(oauth.ok).toBe(true);
    });
    const calls = upstream.requests.slice(before);
    expect(calls.map((entry) => entry.authorization)).toEqual([
      'Bearer tm_vk_pass',
      'Bearer oauth-access',
    ]);
    expect(calls.every((entry) => entry.method === 'GET' && entry.url === '/v1/usage/t3code')).toBe(true);
  });

  test('a missing or unusable credential is not configured, not a provider failure', async () => {
    await withService(async ({ read }) => {
      expect(await readResult(read, {})).toEqual({
        ok: false,
        configured: false,
        error: 'Not configured',
        usage: null,
      });
      expect(await readResult(read, { 'routerplus-pass': { type: 'api', key: '  ' } })).toMatchObject({
        ok: false,
        configured: true,
        usage: null,
      });
    });
  });

  test('RouterPlus refusals, server errors and non-JSON answers reach the card as errors', async () => {
    await withService(async ({ read }) => {
      const credentials = { 'routerplus-pass': { type: 'api', key: 'tm_vk_test' } };

      reply = { status: 401, body: { error: { message: 'Invalid API key' } } };
      expect(await readResult(read, credentials)).toMatchObject({
        ok: false,
        configured: true,
        usage: null,
        error: expect.stringContaining('refused the API key: Invalid API key'),
      });

      reply = { status: 403, body: { error: { message: 'Forbidden' } } };
      expect(await readResult(read, credentials)).toMatchObject({
        ok: false,
        configured: true,
        usage: null,
        error: expect.stringContaining('refused the API key: Forbidden'),
      });

      reply = { status: 503, body: { error: 'upstream unavailable' } };
      const unavailable = await readResult(read, credentials);
      expect(unavailable.error).toContain('RouterPlus answered 503: upstream unavailable');
      expect(schemas.data['usage.read'].parse(unavailable)).toEqual(unavailable);

      reply = { status: 200, body: '<html>oops</html>' };
      expect(await readResult(read, credentials)).toMatchObject({
        ok: false,
        configured: true,
        error: 'RouterPlus answered with something other than JSON.',
      });

      reply = { status: 200, body: { accounts: [{ windows: [{ id: 'key-limit', usedPercent: 12 }] }] } };
      expect(await readResult(read, credentials)).toEqual({
        ok: true,
        configured: true,
        planLabel: 'RouterPlus',
        usage: { windows: { key_limit: { usedPercent: 12 } } },
      });
    });
  });

  test('a network failure is reported without leaking the key', async () => {
    const result = await readUsage(
      { type: 'api', key: 'tm_vk_secret_value' },
      { fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } },
    );
    expect(result).toMatchObject({
      ok: false,
      configured: true,
      usage: null,
      error: expect.stringContaining('RouterPlus did not answer: connect ECONNREFUSED'),
    });
    expect(JSON.stringify(result)).not.toContain('tm_vk_secret_value');
  });

  test('refuses a caller without the bearer, wrong routes and bodies that are not usage.read', async () => {
    await withService(async ({ origin, token, read }) => {
      expect((await fetch(`${origin}/quota`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${origin}/health`)).status).toBe(401);
      const health = await fetch(`${origin}/health`, { headers: { authorization: `Bearer ${token}` } });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });

      expect((await fetch(`${origin}/other`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
      expect((await read({}, { v: 2 })).status).toBe(400);
      expect((await read({}, { method: 'something.else' })).status).toBe(400);
      expect((await read({})).status).toBe(200);
      const badJson = await fetch(`${origin}/quota`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: '{',
      });
      expect(badJson.status).toBe(400);
      const badCredentials = await read({ 'routerplus-pass': 'not-an-object' });
      expect(badCredentials.status).toBe(400);
    });
  });
});

describe('extension manifest', () => {
  test('parses as a quota provider with an embedded OpenCode plugin on OpenChamber 2.7.1 and newer', () => {
    const manifestText = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = parseManifestJson(manifestText, { hostVersion: '2.12.0' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.version).toBe('1.0.0');
    expect(parsed.manifest.contributes.panel).toMatchObject({
      id: 'routerplus-pass',
      name: 'RouterPlus Pass',
      icon: 'routerplus.svg',
    });
    expect(parsed.manifest.contributes.service).toMatchObject({
      entry: 'service/main.js',
      runtime: 'host',
      provides: ['quota'],
    });
    expect(parsed.manifest.contributes.quota).toEqual({ providers: ['routerplus-pass'] });
    expect(parsed.manifest.contributes.opencodePlugin).toBe('routerplus-opencode-plugin');
    expect(parsed.manifest.contributes.providerLogos).toEqual({
      'routerplus-pass': 'routerplus.svg',
    });
    expect(parseManifestJson(manifestText, { hostVersion: '2.7.0' })).toMatchObject({
      ok: false,
      code: 'host-too-old',
    });

    const icon = readFileSync(new URL('../routerplus.svg', import.meta.url), 'utf8');
    expect(icon).toContain('viewBox="265 140 32 32"');
    expect(icon).toContain('fill="currentColor"');
    expect(icon).not.toContain('#315CDA');
  });
});
