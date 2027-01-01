// RouterPlus provider for OpenCode 2, shipped inside the OpenChamber
// extension. OpenCode imports this folder directly, with nothing installed
// beside it, so the file has no dependencies.

export const PROVIDER_ID = 'routerplus-pass';
export const PROVIDER_NAME = 'RouterPlus Pass';
export const MODEL_ID = 'deepseek/deepseek-v4.1-flash-1214';
export const MODEL_NAME = 'DeepSeek V4.1 Flash 1214';
export const BASE_URL = 'https://api.routerplus.com/v1';
export const PACKAGE = 'aisdk:@ai-sdk/openai-compatible@2.0.41';
export const PLACEHOLDER = 'opencode2-routerplus-key';

const providerInfo = () => ({
  id: PROVIDER_ID,
  integrationID: PROVIDER_ID,
  name: PROVIDER_NAME,
  activation: 'auto',
  package: PACKAGE,
  settings: { baseURL: BASE_URL },
});

const THINKING_LEVELS = ['none', 'low', 'high', 'max'];

// RouterPlus Pass counts usage at DeepSeek's peak list price every hour:
// $0.30 input, $0.006 cached input and $1.20 output per 1M tokens.
const modelInfo = () => ({
  id: MODEL_ID,
  modelID: MODEL_ID,
  providerID: PROVIDER_ID,
  name: MODEL_NAME,
  capabilities: {
    tools: true,
    input: ['text', 'image'],
    output: ['text'],
  },
  variants: THINKING_LEVELS.map((level) => ({
    id: level,
    settings: { reasoningEffort: level },
  })),
  time: { released: Date.parse('2026-12-14') || 0 },
  cost: [{ input: 0.3, output: 1.2, cache: { read: 0.006, write: 0 } }],
  status: 'active',
  enabled: true,
  limit: { context: 1048576, output: 393216 },
});

export function keyOf(value) {
  if (!value || typeof value !== 'object') return '';
  if (typeof value.key === 'string') return value.key.trim();
  if (typeof value.access === 'string') return value.access.trim();
  return '';
}

/**
 * Replace the SDK's placeholder bearer with the key for the active RouterPlus
 * connection on each request. Reading it per request also follows a key
 * switch without rebuilding the provider.
 */
export function withApiKey(next, getKey) {
  const send = typeof next === 'function' ? next : fetch;
  return async (input, init = {}) => {
    const key = await getKey();
    const request = input instanceof Request ? input : null;
    const headers = new Headers(init.headers ?? request?.headers ?? undefined);
    for (const [name, value] of [...headers.entries()]) {
      if (!value.includes(PLACEHOLDER)) continue;
      if (key) headers.set(name, value.replaceAll(PLACEHOLDER, key));
      else headers.delete(name);
    }
    if (request) {
      const method = init.method ?? request.method;
      const body = init.body !== undefined
        ? init.body
        : method === 'GET' || method === 'HEAD'
          ? undefined
          : await request.text();
      return send(request.url, { ...init, method, headers, body, signal: init.signal ?? request.signal });
    }
    return send(input, { ...init, headers });
  };
}

async function setup(ctx) {
  const activeKey = async () => {
    const connection = await ctx.integration?.connection?.active?.(PROVIDER_ID).catch(() => undefined);
    if (!connection) return '';
    const value = await ctx.integration?.connection?.resolve?.(connection).catch(() => undefined);
    return keyOf(value);
  };

  if (ctx.integration?.transform) {
    await ctx.integration.transform((editor) => {
      try {
        editor.update?.(PROVIDER_ID, (integration) => {
          if (integration && (!integration.name || integration.name === PROVIDER_ID)) {
            integration.name = PROVIDER_NAME;
          }
        });
      } catch {}
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: { type: 'key', label: 'RouterPlus Pass API key' },
      });
    });
  }

  if (ctx.provider?.transform) {
    await ctx.provider.transform((editor) => {
      editor.add({ info: providerInfo(), models: [modelInfo()] });
    });
  }

  if (ctx.aisdk?.hook) {
    await ctx.aisdk.hook('sdk', async (event) => {
      const options = event?.options;
      if (!options || options.__routerplusPass) return;
      const configured = typeof options.apiKey === 'string' && options.apiKey !== PLACEHOLDER
        ? options.apiKey
        : '';
      const getKey = async () => (await activeKey()) || configured;
      options.__routerplusPass = true;
      options.apiKey = PLACEHOLDER;
      options.fetch = withApiKey(options.fetch, getKey);
    }, { providerID: PROVIDER_ID });
  }
}

export default { id: 'routerplus-pass-provider', setup };
