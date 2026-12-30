// Three wire formats cover every provider. Internal messages are:
//   { role: 'user', content, images? }
//   { role: 'assistant', content, toolCalls: [{ id, name, args }], raw? }
//   { role: 'tool', id, name, content, isError? }

export const PROVIDERS = {
  google: { key: 'GOOGLE_API_KEY', api: 'chat', base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' },
  anthropic: { key: 'ANTHROPIC_API_KEY', api: 'anthropic', base: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-6' },
  openai: { key: 'OPENAI_API_KEY', api: 'responses', base: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' },
  deepseek: { key: 'DEEPSEEK_API_KEY', api: 'chat', base: 'https://api.deepseek.com', model: 'deepseek-flash' },
  groq: { key: 'GROQ_API_KEY', api: 'chat', base: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
  ollama: { key: null, api: 'chat', base: 'http://127.0.0.1:11434/v1', model: null }
};

export function resolveProvider(name, model) {
  const p = PROVIDERS[name];
  if (!p) throw new Error(`Unknown provider "${name}". Choose: ${Object.keys(PROVIDERS).join(', ')}`);
  const upper = name.toUpperCase();
  return {
    ...p,
    name,
    base: (process.env[`BEX_${upper}_BASE_URL`] || p.base).replace(/\/$/, ''),
    model: model || process.env[`BEX_${upper}_MODEL`] || (name === 'google' && process.env.BEX_GEMINI_MODEL) || p.model,
    apiKey: p.key ? process.env[p.key] : null
  };
}

export const configured = () => Object.entries(PROVIDERS).filter(([, p]) => p.key && process.env[p.key]).map(([n]) => n);

async function ensureModel(p, signal) {
  if (p.model) return;
  const res = await fetch(`${p.base}/models`, { signal });
  const id = res.ok ? (await res.json()).data?.[0]?.id : null;
  if (!id) throw new Error(`No model found for ${p.name}. Set BEX_${p.name.toUpperCase()}_MODEL.`);
  p.model = id;
}

export async function* sse(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  }
}

async function post(url, headers, payload, signal) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload), signal, redirect: 'error' }); }
    catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(`Cannot reach ${new URL(url).host}: ${e.cause?.message || e.cause?.code || e.message}`);
    }
    if (res.ok) return res;
    const text = (await res.text()).slice(0, 600);
    if (attempt >= 3 || !(res.status === 429 || res.status >= 500)) {
      throw Object.assign(new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text}`), { status: res.status });
    }
    const wait = Math.min(Number(res.headers.get('retry-after')) || 2 ** attempt, 30) * 1000;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, wait);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  }
}

// Opaque state (reasoning, thought signatures) is only valid for the provider and
// model that produced it, so history from anywhere else is flattened to text.
const own = (m, p) => m.raw && m.raw.provider === p.name && m.raw.model === p.model;

export function portable(messages, p) {
  const native = new Set();
  return messages.map((m) => {
    if (m.role === 'assistant') {
      if (own(m, p)) { for (const t of m.toolCalls ?? []) native.add(t.id); return m; }
      const calls = (m.toolCalls ?? []).map((t) => `[called ${t.name} ${t.args}]`);
      return { role: 'assistant', content: [m.content, ...calls].filter(Boolean).join('\n') || '(no text)' };
    }
    if (m.role === 'tool' && !native.has(m.id)) return { role: 'user', content: `[result of ${m.name}]\n${m.content}` };
    return m;
  });
}

async function chat(p, { system, messages, tools, signal, onText }) {
  const wire = [{ role: 'system', content: system }];
  for (const m of portable(messages, p)) {
    if (m.role === 'tool') wire.push({ role: 'tool', tool_call_id: m.id, content: m.content });
    else if (m.role === 'assistant') wire.push(m.raw?.data ?? { role: 'assistant', content: m.content });
    else if (m.images?.length) wire.push({ role: 'user', content: [{ type: 'text', text: m.content }, ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))] });
    else wire.push({ role: 'user', content: m.content });
  }
  const payload = { model: p.model, messages: wire, stream: true, stream_options: { include_usage: true } };
  if (tools.length) payload.tools = tools.map((t) => ({ type: 'function', function: t }));
  const res = await post(`${p.base}/chat/completions`, p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {}, payload, signal);

  let content = '', reasoning = '', usage, finish;
  const calls = [], byIndex = new Map();
  for await (const event of sse(res.body)) {
    if (event.error) throw new Error(event.error.message || JSON.stringify(event.error));
    usage = event.usage || usage;
    const choice = event.choices?.[0];
    if (!choice) continue;
    finish = choice.finish_reason || finish;
    const d = choice.delta || {};
    if (d.content) { content += d.content; onText(d.content); }
    if (d.reasoning_content) reasoning += d.reasoning_content;
    for (const part of d.tool_calls ?? []) {
      // Some servers reuse one index for parallel calls; a new id means a new call.
      const current = part.index !== undefined ? byIndex.get(part.index) : calls.at(-1);
      let slot = !part.id || current?.id === part.id ? current : calls.find((x) => x.id === part.id);
      if (!slot) {
        slot = { id: part.id || `call_${Date.now()}_${calls.length}`, type: 'function', function: { name: '', arguments: '' } };
        calls.push(slot);
      }
      if (part.index !== undefined) byIndex.set(part.index, slot);
      const { index, id, type, function: fn, ...extra } = part;
      Object.assign(slot, extra);
      if (fn?.name) slot.function.name = fn.name;
      if (fn?.arguments) slot.function.arguments += fn.arguments;
    }
  }
  if (!finish) throw new Error('The model stream ended early.');
  const toolCalls = calls;
  // APIs reject an assistant turn with neither text nor tool calls.
  const data = { role: 'assistant', content: content || (toolCalls.length ? null : '(no text)') };
  if (toolCalls.length) data.tool_calls = toolCalls;
  if (reasoning) data.reasoning_content = reasoning;
  return {
    content,
    toolCalls: toolCalls.map((t) => ({ id: t.id, name: t.function.name, args: t.function.arguments })),
    raw: { provider: p.name, model: p.model, data },
    truncated: finish === 'length',
    usage: { input: usage?.prompt_tokens ?? 0, output: usage?.completion_tokens ?? 0 }
  };
}

async function responses(p, { system, messages, tools, signal, onText }) {
  const input = [];
  for (const m of portable(messages, p)) {
    if (m.role === 'tool') input.push({ type: 'function_call_output', call_id: m.id, output: m.content });
    else if (m.role === 'assistant') input.push(...(m.raw?.data ?? [{ role: 'assistant', content: m.content }]));
    else if (m.images?.length) input.push({ role: 'user', content: [{ type: 'input_text', text: m.content }, ...m.images.map((i) => ({ type: 'input_image', image_url: `data:${i.mime};base64,${i.data}` }))] });
    else input.push({ role: 'user', content: m.content });
  }
  const payload = { model: p.model, instructions: system, input, stream: true, store: false, include: ['reasoning.encrypted_content'] };
  if (tools.length) payload.tools = tools.map((t) => ({ type: 'function', strict: false, ...t }));
  const res = await post(`${p.base}/responses`, { authorization: `Bearer ${p.apiKey}` }, payload, signal);

  let content = '', final;
  const items = [];
  for await (const event of sse(res.body)) {
    if (event.type === 'response.output_text.delta') { content += event.delta; onText(event.delta); }
    else if (event.type === 'response.output_item.done') items.push(event.item);
    else if (event.type === 'response.completed' || event.type === 'response.incomplete') final = event.response;
    else if (event.type === 'response.failed' || event.type === 'error') throw new Error(event.response?.error?.message || event.message || 'OpenAI request failed');
  }
  if (!final) throw new Error('The model stream ended early.');
  return {
    content,
    toolCalls: items.filter((i) => i.type === 'function_call').map((i) => ({ id: i.call_id, name: i.name, args: i.arguments })),
    raw: { provider: p.name, model: p.model, data: items },
    truncated: final.status === 'incomplete',
    usage: { input: final.usage?.input_tokens ?? 0, output: final.usage?.output_tokens ?? 0 }
  };
}

async function anthropic(p, { system, messages, tools, signal, onText }) {
  const wire = [];
  const push = (role, blocks) => {
    const last = wire.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else wire.push({ role, content: [...blocks] });
  };
  for (const m of portable(messages, p)) {
    if (m.role === 'tool') push('user', [{ type: 'tool_result', tool_use_id: m.id, content: m.content, is_error: Boolean(m.isError) }]);
    else if (m.role === 'assistant') push('assistant', m.raw?.data ?? [{ type: 'text', text: m.content }]);
    else push('user', [...(m.images ?? []).map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } })), { type: 'text', text: m.content }]);
  }
  const payload = { model: p.model, max_tokens: 16000, stream: true, system, messages: wire, cache_control: { type: 'ephemeral' } };
  if (tools.length) payload.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const res = await post(`${p.base}/messages`, { 'x-api-key': p.apiKey, 'anthropic-version': '2023-06-01' }, payload, signal);

  const blocks = [], json = [];
  let content = '', stop, input = 0, output = 0;
  for await (const e of sse(res.body)) {
    if (e.type === 'error') throw new Error(e.error?.message || 'Anthropic request failed');
    if (e.type === 'message_start') {
      const u = e.message.usage || {};
      input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    } else if (e.type === 'content_block_start') { blocks[e.index] = { ...e.content_block }; json[e.index] = ''; }
    else if (e.type === 'content_block_delta') {
      const b = blocks[e.index], d = e.delta;
      if (d.type === 'text_delta') { b.text = (b.text || '') + d.text; content += d.text; onText(d.text); }
      else if (d.type === 'input_json_delta') json[e.index] += d.partial_json;
      else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking;
      else if (d.type === 'signature_delta') b.signature = (b.signature || '') + d.signature;
    } else if (e.type === 'message_delta') { stop = e.delta.stop_reason || stop; output = e.usage?.output_tokens ?? output; }
  }
  if (!stop) throw new Error('The model stream ended early.');
  const toolCalls = [];
  blocks.forEach((b, i) => {
    if (b?.type !== 'tool_use') return;
    const args = json[i] || '{}';
    try { b.input = JSON.parse(args); } catch { b.input = {}; }
    toolCalls.push({ id: b.id, name: b.name, args });
  });
  const data = blocks.filter((b) => b && !(b.type === 'text' && !b.text));
  if (!data.some((b) => b.type === 'text' || b.type === 'tool_use')) data.push({ type: 'text', text: '(no text)' });
  return { content, toolCalls, raw: { provider: p.name, model: p.model, data }, truncated: stop === 'max_tokens', usage: { input, output } };
}

const ADAPTERS = { chat, responses, anthropic };

export async function complete(provider, request) {
  if (provider.key && !provider.apiKey) throw new Error(`${provider.key} is not set.`);
  await ensureModel(provider, request.signal);
  return ADAPTERS[provider.api](provider, request);
}
