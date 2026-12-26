import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateMediaUsd } from '../lib/webAccess/spendGuard.ts';
import { adapter } from '../lib/providers/media/direct/minimax.ts';
import type { MediaAdapterContext, MediaSubmitRequest } from '../lib/providers/media/contract.ts';

const key = 'secret-key-12345';
function harness(
  responses: { status?: number; body: unknown }[] = [{ body: { task_id: 'job', base_resp: { status_code: 0 } } }],
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fake: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    const next = responses.shift();
    assert.ok(next, 'unexpected fetch');
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const ctx: MediaAdapterContext = { apiKey: key, baseUrl: 'https://proxy.example/v1', fetch: fake };
  return { ctx, calls };
}
const frame = {
  role: 'first-frame' as const,
  url: 'https://example.test/image.png',
  mimeType: 'image/png',
};
const source = {
  role: 'source-video' as const,
  url: 'https://example.test/source.mp4',
  mimeType: 'video/mp4',
};
function req(
  model: string, task: MediaSubmitRequest['task'], inputs: MediaSubmitRequest['inputs'] = [],
): MediaSubmitRequest {
  return { model: `minimax/${model}`, task, prompt: 'a scene', inputs };
}

test('each model uses its documented endpoint and wire model', async () => {
  for (const [id, task, inputs, endpoint, wire] of [
    ['hailuo-2.3', 'text-to-video', [], '/v1/video_generation', 'MiniMax-Hailuo-2.3'],
    ['hailuo-2.3-fast', 'image-to-video', [frame], '/v1/video_generation', 'MiniMax-Hailuo-2.3-Fast'],
    ['minimax-h3', 'text-to-video', [], '/v2/video_generation', 'MiniMax-H3'],
    ['minimax-h3-max', 'image-to-video', [frame], '/v2/video_generation', 'MiniMax-H3-Max'],
    ['hailuo-h3-regen', 'video-upscale', [source], '/v2/video_regeneration', 'MiniMax-H3'],
  ] as const) {
    const h = harness();
    const request = req(id, task, inputs);
    if (id === 'minimax-h3') Object.assign(request, { durationSec: 5, resolution: '2K', aspectRatio: '16:9' });
    if (id === 'minimax-h3-max') Object.assign(request, { durationSec: 5, resolution: '768P' });
    await adapter.submit(h.ctx, request);
    const call = h.calls[0]!;
    assert.equal(call.url, `https://proxy.example${endpoint}`);
    assert.equal(call.init.method, 'POST');
    assert.equal((call.init.headers as Record<string, string>).authorization, `Bearer ${key}`);
    const body = JSON.parse(String(call.init.body));
    assert.equal(body.model, wire);
    if (endpoint === '/v1/video_generation') assert.equal(body.prompt, 'a scene');
    else assert.equal(body.content[0].text, 'a scene');
    if (id === 'hailuo-h3-regen') assert.equal(body.content[1].role, 'base_video');
  }
});

test('v1 and v2 poll states and retrieve output', async () => {
  for (const [status, expected] of [['Queueing', 'queued'], ['Processing', 'running']] as const) {
    const h = harness([{ body: { status, base_resp: { status_code: 0 } } }]);
    assert.equal((await adapter.poll(h.ctx, { providerJobId: 'j', resume: { version: 'v1' } })).status, expected);
  }
  const h = harness([
    { body: { status: 'Success', file_id: 'file', base_resp: { status_code: 0 } } },
    { body: { file: { download_url: 'https://example.test/out.mp4' }, base_resp: { status_code: 0 } } },
  ]);
  const result = await adapter.poll(h.ctx, { providerJobId: 'j', resume: { version: 'v1' } });
  assert.deepEqual(result, {
    status: 'succeeded',
    outputs: [{ kind: 'video', mimeType: 'video/mp4', url: 'https://example.test/out.mp4' }],
  });
  assert.match(h.calls[1]!.url, /files\/retrieve\?file_id=file/);
  for (const status of ['queued', 'running', 'cancelled'] as const) {
    const v2 = harness([{ body: { task: { status } } }]);
    assert.equal(
      (await adapter.poll(v2.ctx, { providerJobId: 'j', resume: { version: 'v2' } })).status,
      status === 'cancelled' ? 'canceled' : status,
    );
  }
  const v2 = harness([{ body: { task: { status: 'succeeded', content: { url: 'https://example.test/out.mp4' } } } }]);
  assert.equal((await adapter.poll(v2.ctx, { providerJobId: 'j', resume: { version: 'v2' } })).status, 'succeeded');
  const bad = harness([{ body: { task: { status: 'failed', error: { code: '1026', message: `blocked ${key}` } } } }]);
  const failure = await adapter.poll(bad.ctx, { providerJobId: 'j', resume: { version: 'v2' } });
  assert.equal(failure.status, 'failed');
  if (failure.status === 'failed') {
    assert.equal(failure.error.category, 'moderation');
    assert.ok(!failure.error.message.includes(key));
  }
});

test('HTTP and vendor errors are classified and redact secrets', async () => {
  for (const [status, category, retryable] of [
    [401, 'auth', false], [403, 'auth', false], [429, 'rate-limit', true], [503, 'upstream', true],
  ] as const) {
    const h = harness([{ status, body: { message: `bad ${key}` } }]);
    await assert.rejects(adapter.submit(h.ctx, req('hailuo-2.3', 'text-to-video')), (e: unknown) => {
      const detail = adapter.normalizeError(e);
      assert.equal(detail.category, category);
      assert.equal(detail.retryable, retryable);
      assert.match(detail.code, /^MINIMAX_/);
      assert.ok(!detail.message.includes(key));
      return true;
    });
  }
  for (const [code, category] of [
    [1002, 'rate-limit'], [1004, 'auth'], [1008, 'quota'], [1026, 'moderation'], [2013, 'invalid-request'],
  ] as const) {
    const h = harness([{ body: { base_resp: { status_code: code, status_msg: `bad ${key}` } } }]);
    await assert.rejects(adapter.submit(h.ctx, req('hailuo-2.3', 'text-to-video')), (e: unknown) => {
      const detail = adapter.normalizeError(e);
      assert.equal(detail.category, category);
      assert.ok(!detail.message.includes(key));
      return true;
    });
  }
});

test('invalid inputs and unknown options are refused without network', async () => {
  const h = harness([]);
  for (const request of [
    { ...req('hailuo-2.3-fast', 'text-to-video'), vendorOptions: {} },
    { ...req('hailuo-2.3', 'text-to-video'), vendorOptions: { nonsense: true } },
    { ...req('hailuo-2.3', 'text-to-video'), durationSec: 10, resolution: '1080P' },
    { ...req('hailuo-2.3', 'text-to-video'), seed: 1 },
    { ...req('minimax-h3', 'text-to-video'), durationSec: 5, resolution: '2K' },
  ]) await assert.rejects(adapter.submit(h.ctx, request));
  assert.equal(h.calls.length, 0);
});

test('catalog, prices, region and free key validation', async () => {
  assert.equal(adapter.errorPrefix, 'MINIMAX');
  assert.ok(adapter.normalizeError(new Error('x')).code.startsWith(adapter.errorPrefix + '_'));
  assert.equal(adapter.listModels().filter(model => model.kind === 'video').length, 5);
  for (const model of adapter.listModels()) {
    assert.match(model.id, /^minimax\/[a-z0-9.-]+$/);
    for (const price of model.pricing) {
      assert.match(price.source, /^https:\/\//);
      assert.equal(price.checkedAt, '2026-11-26');
    }
  }
  const h = harness([{ body: { files: [], base_resp: { status_code: 0 } } }]);
  assert.deepEqual(await adapter.validateKey(h.ctx), { ok: true });
  assert.equal(h.calls[0]!.url, 'https://proxy.example/v1/files/list');
  assert.equal(h.calls[0]!.init.method, 'GET');
  const cn = harness();
  delete cn.ctx.baseUrl;
  cn.ctx.extra = { region: 'cn_zh' };
  await adapter.submit(cn.ctx, req('hailuo-2.3', 'text-to-video'));
  assert.match(cn.calls[0]!.url, /^https:\/\/api\.minimaxi\.com\/v1\//);
});


test('unknown errors, validation errors and network errors never expose key', async () => {
  assert.ok(!adapter.normalizeError(new Error(`oops ${key}`)).message.includes(key));
  const h = harness([]);
  await assert.rejects(adapter.submit(h.ctx, req(key, 'text-to-video')), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes(key));
    assert.ok(!adapter.normalizeError(error).message.includes(key));
    return true;
  });
  h.ctx.fetch = async () => {
    throw new Error(`connection ${key}`);
  };
  await assert.rejects(adapter.submit(h.ctx, req('hailuo-2.3', 'text-to-video')), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes(key));
    return true;
  });
});

test('speech models use synchronous regional synthesis and return MP3 bytes', async () => {
  const models = adapter.listModels().filter(model => model.kind === 'audio');
  assert.equal(models.length, 8);
  assert.deepEqual(models.map(model => model.upstreamId), [
    'speech-2.8-hd', 'speech-2.8-turbo', 'speech-2.6-hd', 'speech-2.6-turbo',
    'speech-02-hd', 'speech-02-turbo', 'speech-01-hd', 'speech-01-turbo',
  ]);
  for (const model of models) {
    assert.deepEqual(model.tasks, ['text-to-audio']);
    for (const prompt of [undefined, 'Hello']) {
      const request: MediaSubmitRequest = { model: model.id, task: 'text-to-audio', inputs: [], ...(prompt ? { prompt } : {}) };
      assert.equal(estimateMediaUsd(model, request).usd, null);
    }
    assert.deepEqual(model.params.options, [{ name: 'voice_id', type: 'voice', required: true }]);
  }
  for (const [region, host] of [['cn_zh', 'api.minimaxi.com'], ['global_en', 'api.minimax.io']] as const) {
    const h = harness([{ body: { data: { status: 2, audio: '00aBff' }, base_resp: { status_code: 0 } } }]);
    delete h.ctx.baseUrl;
    h.ctx.extra = { region };
    const request = { ...req('speech-2.8-hd', 'text-to-audio'), vendorOptions: { voice_id: 'example' } };
    const job = await adapter.submit(h.ctx, request);
    assert.equal(h.calls[0]!.url, `https://${host}/v1/t2a_v2`);
    assert.equal(h.calls[0]!.init.method, 'POST');
    assert.deepEqual(JSON.parse(String(h.calls[0]!.init.body)), {
      model: 'speech-2.8-hd', text: request.prompt, stream: false, output_format: 'hex',
      voice_setting: { voice_id: 'example' }, audio_setting: { format: 'mp3' },
    });
    const state = await adapter.poll(h.ctx, job);
    assert.deepEqual(state, { status: 'succeeded', outputs: [
      { kind: 'audio', bytes: Buffer.from([0, 0xab, 0xff]), mimeType: 'audio/mpeg' },
    ] });
    assert.equal((await adapter.poll(h.ctx, job)).status, 'failed');
    assert.equal(h.calls.length, 1);
  }
});

test('speech rejects invalid requests and incomplete audio', async () => {
  const request = { ...req('speech-2.8-turbo', 'text-to-audio'), vendorOptions: { voice_id: 'example' } };
  const h = harness([]);
  for (const overrides of [{ vendorOptions: {} }, { inputs: [frame] }, { prompt: ' ' }, { durationSec: 3 }])
    await assert.rejects(adapter.submit(h.ctx, { ...request, ...overrides }));
  assert.equal(h.calls.length, 0);
  for (const data of [null, { status: 1, audio: '12' }, { status: 2, audio: 'a' }, { status: 2, audio: 'zz' }])
    await assert.rejects(adapter.submit(harness([{ body: { data } }]).ctx, request), /speech audio/);
  await assert.rejects(adapter.submit(harness([{ body: { base_resp: { status_code: 1004, status_msg: 'invalid key' } } }]).ctx, request), /invalid key/);
});

test('the speech picker reads available system voices with the regional key', async () => {
  const h = harness([{ body: { system_voice: [{ voice_id: 'first', voice_name: 'First' }, {}, { voice_id: 'second' }] } }]);
  assert.deepEqual(await adapter.listVoices!(h.ctx), [{ id: 'first', name: 'First' }, { id: 'second', name: 'second' }]);
  assert.equal(h.calls[0]!.url, 'https://proxy.example/v1/get_voice');
  assert.deepEqual(JSON.parse(String(h.calls[0]!.init.body)), { voice_type: 'system' });
});

test('speech and voice discovery refuse missing keys and oversized text before transport', async () => {
  const h = harness([]);
  const request = { ...req('speech-2.8-turbo', 'text-to-audio'), vendorOptions: { voice_id: 'speaker' } };
  await assert.rejects(adapter.submit(h.ctx, { ...request, prompt: 'a'.repeat(10000) }));
  const ctx = { ...h.ctx, apiKey: '  ' };
  await assert.rejects(adapter.submit(ctx, request));
  await assert.rejects(adapter.listVoices!(ctx));
  assert.equal(h.calls.length, 0);
});
