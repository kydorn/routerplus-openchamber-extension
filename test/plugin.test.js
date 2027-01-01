import { describe, expect, test } from 'bun:test';

import plugin, {
  BASE_URL,
  MODEL_ID,
  MODEL_NAME,
  PACKAGE,
  PLACEHOLDER,
  PROVIDER_ID,
  PROVIDER_NAME,
  keyOf,
  withApiKey,
} from '../routerplus-opencode-plugin/index.js';

const makeCtx = ({ active = null, value = null } = {}) => {
  const addedProviders = [];
  const methods = [];
  const hooks = [];
  const integrations = new Map();
  const ctx = {
    integration: {
      connection: {
        active: async (id) => (id === PROVIDER_ID ? active : null),
        resolve: async () => value,
      },
      transform: async (callback) => callback({
        update: (id, update) => {
          const current = integrations.get(id) ?? { id, name: id };
          update(current);
          integrations.set(id, current);
        },
        method: {
          update: (input) => methods.push(input),
        },
      }),
    },
    provider: {
      transform: async (callback) => callback({
        add: (input) => addedProviders.push(input),
      }),
    },
    aisdk: {
      hook: async (name, callback, options) => hooks.push({ name, callback, options }),
    },
  };
  return { ctx, addedProviders, methods, hooks, integrations };
};

const headerOf = (headers, name) => new Headers(headers).get(name);

describe('embedded OpenCode plugin', () => {
  test('exposes the OpenCode 2 { id, setup } entry', () => {
    expect(plugin.id).toBe('routerplus-pass-provider');
    expect(typeof plugin.setup).toBe('function');
  });

  test('registers the RouterPlus API key method and the single-model provider', async () => {
    const fake = makeCtx();
    await plugin.setup(fake.ctx);

    expect(fake.integrations.get(PROVIDER_ID)).toEqual({ id: PROVIDER_ID, name: PROVIDER_NAME });
    expect(fake.methods).toEqual([
      { integrationID: PROVIDER_ID, method: { type: 'key', label: 'RouterPlus Pass API key' } },
    ]);

    expect(fake.addedProviders).toHaveLength(1);
    const [{ info, models }] = fake.addedProviders;
    expect(info).toEqual({
      id: PROVIDER_ID,
      integrationID: PROVIDER_ID,
      name: PROVIDER_NAME,
      activation: 'auto',
      package: PACKAGE,
      settings: { baseURL: BASE_URL },
    });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: MODEL_ID,
      modelID: MODEL_ID,
      providerID: PROVIDER_ID,
      name: MODEL_NAME,
      status: 'active',
      enabled: true,
      limit: { context: 1048576, output: 393216 },
      capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
      cost: [{ input: 0.3, output: 1.2, cache: { read: 0.006, write: 0 } }],
      variants: [
        { id: 'none', settings: { reasoningEffort: 'none' } },
        { id: 'low', settings: { reasoningEffort: 'low' } },
        { id: 'high', settings: { reasoningEffort: 'high' } },
        { id: 'max', settings: { reasoningEffort: 'max' } },
      ],
    });

    expect(fake.hooks).toHaveLength(1);
    expect(fake.hooks[0]).toMatchObject({ name: 'sdk', options: { providerID: PROVIDER_ID } });
  });

  test('sdk hook signs requests with the active connection key, following a key switch', async () => {
    const fake = makeCtx({ active: { type: 'credential', id: 'cred-1' }, value: { type: 'key', key: 'tm_vk_first' } });
    await plugin.setup(fake.ctx);

    const calls = [];
    const stub = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response('{}');
    };
    const options = { fetch: stub };
    await fake.hooks[0].callback({ options });
    expect(options.apiKey).toBe(PLACEHOLDER);

    await options.fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PLACEHOLDER}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(headerOf(calls[0].init.headers, 'authorization')).toBe('Bearer tm_vk_first');
    expect(headerOf(calls[0].init.headers, 'content-type')).toBe('application/json');

    fake.ctx.integration.connection.resolve = async () => ({ type: 'oauth', access: 'tm_vk_second' });
    await options.fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
      body: '{}',
    });
    expect(headerOf(calls[1].init.headers, 'authorization')).toBe('Bearer tm_vk_second');

    // Request objects are accepted as well.
    await options.fetch(new Request(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
      body: '{"model":"deepseek/deepseek-v4.1-flash-1214"}',
    }));
    expect(calls[2].url).toBe(`${BASE_URL}/chat/completions`);
    expect(headerOf(calls[2].init.headers, 'authorization')).toBe('Bearer tm_vk_second');
    expect(calls[2].init.body).toBe('{"model":"deepseek/deepseek-v4.1-flash-1214"}');
  });

  test('a configured provider apiKey works as fallback and no key removes the placeholder', async () => {
    const fake = makeCtx();
    await plugin.setup(fake.ctx);

    const calls = [];
    const options = {
      apiKey: 'tm_vk_configured',
      fetch: async (url, init) => { calls.push(init); return new Response('{}'); },
    };
    await fake.hooks[0].callback({ options });
    await options.fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
      body: '{}',
    });
    expect(headerOf(calls[0].headers, 'authorization')).toBe('Bearer tm_vk_configured');

    const empty = { fetch: async (url, init) => { calls.push(init); return new Response('{}'); } };
    await fake.hooks[0].callback({ options: empty });
    await empty.fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PLACEHOLDER}` },
      body: '{}',
    });
    expect(headerOf(calls[1].headers, 'authorization')).toBeNull();

    // Running the hook again on the same options object does not double-wrap it.
    const wrapped = options.fetch;
    await fake.hooks[0].callback({ options });
    expect(options.fetch).toBe(wrapped);
  });

  test('keyOf reads API and OAuth credentials and ignores empty values', () => {
    expect(keyOf({ type: 'api', key: ' tm_vk_api ' })).toBe('tm_vk_api');
    expect(keyOf({ type: 'key', key: 'tm_vk_key' })).toBe('tm_vk_key');
    expect(keyOf({ type: 'oauth', access: 'tm_vk_access' })).toBe('tm_vk_access');
    expect(keyOf({ type: 'key', key: '   ' })).toBe('');
    expect(keyOf(null)).toBe('');
    expect(keyOf('tm_vk_string')).toBe('');
  });

  test('withApiKey uses the current key for each request', async () => {
    let key = 'first';
    const calls = [];
    const wrapped = withApiKey(async (url, init) => { calls.push(init); return new Response('{}'); }, async () => key);
    await wrapped('https://example.test', { headers: { authorization: `Bearer ${PLACEHOLDER}` } });
    key = 'second';
    await wrapped('https://example.test', { headers: { authorization: `Bearer ${PLACEHOLDER}` } });
    expect(headerOf(calls[0].headers, 'authorization')).toBe('Bearer first');
    expect(headerOf(calls[1].headers, 'authorization')).toBe('Bearer second');
  });
});
