import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUpapiToolSpecs, type Caller, type ToolCallResult } from '../tools.js';
import { createFacadeEntries } from '../facade.js';
import { handleUpapiMcpRequest } from '../http.js';
import { MAX_ATTACHED_BASE64_CHARS } from '../file-results.js';

/**
 * Until 2026-12-26 a screenshot reached Claude and ChatGPT as its base64 inside a text block.
 *
 * MOCKS ANNOUNCE THEMSELVES. `gateway` stands in for upAPI's gateway and answers both `output`
 * modes with the fields the real one returns; `fetch` stands in for the file store.
 */
const LINK = 'https://files.invalid/op-outputs/made-up.jpg?signature=made-up';
const PICTURE = Buffer.from('a made-up picture');

function gateway(bytes = PICTURE.length) {
  return vi.fn(async (slug: string, input: unknown) => {
    const asked = input as Record<string, unknown>;
    const field = slug === 'html-to-pdf.post' ? 'pdf' : 'image';
    const facts = {
      ...(field === 'image' ? { format: asked['format'] ?? 'png' } : { pages: 1 }),
      bytes,
      finalUrl: 'https://example.com/',
    };
    return asked['output'] === 'url'
      ? { ...facts, fileUrl: LINK, fileUrlExpiresAt: '2026-12-26T15:00:00.000Z' }
      : { ...facts, [field]: PICTURE.toString('base64') };
  });
}

function callOp(caller: Caller, slug: string, input: object, attachPictures?: boolean) {
  const specs = createUpapiToolSpecs({ caller, attachPictures });
  return createFacadeEntries(specs).call.call({ slug, input });
}

function textIn(result: ToolCallResult): string {
  return result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
}

const store = vi.fn<typeof fetch>();

beforeEach(() => {
  store.mockReset();
  store.mockImplementation(async () => new Response(new Uint8Array(PICTURE)));
  vi.stubGlobal('fetch', store);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PAGE = { url: 'https://example.com' };

describe('a screenshot asked for by an assistant', () => {
  it('comes back as an image, with a link beside it and no base64 in the text', async () => {
    const result = await callOp(gateway(), 'screenshot.post', PAGE);

    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toEqual({
      type: 'image',
      data: PICTURE.toString('base64'),
      mimeType: 'image/jpeg',
    });
    expect(JSON.parse(textIn(result))).toMatchObject({
      fileUrl: LINK,
      finalUrl: 'https://example.com/',
    });
    expect(textIn(result)).not.toContain(PICTURE.toString('base64'));
  });

  it('is asked for as a link even when the assistant asks for base64', async () => {
    const caller = gateway();
    await callOp(caller, 'screenshot.post', { ...PAGE, output: 'base64' });
    expect(caller).toHaveBeenCalledTimes(1);
    expect(caller.mock.calls[0]![1]).toEqual({
      ...PAGE,
      format: 'jpeg',
      quality: 60,
      output: 'url',
    });
  });

  it.each([
    [{ format: 'png' }, { format: 'png' }, 'image/png'],
    // The worker refuses `quality` with png, its own default: a quality alone means a JPEG.
    [{ quality: 50 }, { format: 'jpeg', quality: 50 }, 'image/jpeg'],
    [{ format: 'jpeg' }, { format: 'jpeg', quality: 60 }, 'image/jpeg'],
  ])('keeps what the assistant chose: %o', async (chosen, sent, mimeType) => {
    const caller = gateway();
    const result = await callOp(caller, 'screenshot.post', { ...PAGE, ...chosen });
    expect(caller.mock.calls[0]![1]).toEqual({ ...PAGE, ...sent, output: 'url' });
    expect(result.content[0]).toMatchObject({ type: 'image', mimeType });
  });

  it('is offered as a picture, with no choice between base64 and a link', () => {
    for (const slug of ['screenshot.post', 'html-to-pdf.post']) {
      const spec = createUpapiToolSpecs({ caller: gateway() }).find((s) => s.slug === slug)!;
      expect(`${spec.description} ${JSON.stringify(spec.inputSchema)}`).not.toMatch(/base64/i);
      expect(spec.inputSchema['properties']).not.toHaveProperty('output');
    }
  });

  it('is a link for code that runs the operation itself (Mastra, Code Mode)', async () => {
    const spec = createUpapiToolSpecs({ caller: gateway() }).find(
      (s) => s.slug === 'screenshot.post',
    )!;
    const answer = await spec.execute(PAGE);
    expect(answer).toMatchObject({ fileUrl: LINK });
    expect(answer).not.toHaveProperty('image');
  });

  it('is a link alone, never fetched, when it is too big for a tool result', async () => {
    const result = await callOp(gateway(MAX_ATTACHED_BASE64_CHARS), 'screenshot.post', PAGE);
    expect(result.content.map((b) => b.type)).toEqual(['text']);
    expect(textIn(result)).toContain(LINK);
    expect(store).not.toHaveBeenCalled();
  });

  it('is still a link when the picture cannot be read back, and the log never holds the link', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    store.mockRejectedValue(new TypeError(`fetch failed ${LINK}`));
    const result = await callOp(gateway(), 'screenshot.post', PAGE);
    expect(result.isError).toBeUndefined();
    expect(textIn(result)).toContain(LINK);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('files.invalid');
  });

  it('is a link alone for a host that reads text only', async () => {
    const result = await callOp(gateway(), 'screenshot.post', PAGE, false);
    expect(result.content.map((b) => b.type)).toEqual(['text']);
    expect(textIn(result)).toContain(LINK);
    expect(store).not.toHaveBeenCalled();
  });

  it('is a tool error when the file could not be stored', async () => {
    const refused: Caller = async () => {
      throw Object.assign(new Error('The file was produced but could not be stored.'), {
        code: 'SERVICE_UNAVAILABLE',
        status: 503,
      });
    };
    const result = await callOp(refused, 'screenshot.post', PAGE);
    expect(result.isError).toBe(true);
    expect(textIn(result)).toContain('SERVICE_UNAVAILABLE');
  });
});

it('a PDF comes back as a link, without its base64', async () => {
  const result = await callOp(gateway(), 'html-to-pdf.post', { html: '<p>x</p>' });
  expect(result.content.map((b) => b.type)).toEqual(['text']);
  expect(JSON.parse(textIn(result))).toMatchObject({ fileUrl: LINK, pages: 1 });
  expect(textIn(result)).not.toContain(PICTURE.toString('base64'));
  expect(store).not.toHaveBeenCalled();
});

it('leaves the MCP endpoint as an image block a client can show', async () => {
  const response = await handleUpapiMcpRequest(
    new Request('https://app.upapi.io/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'call_op', arguments: { slug: 'screenshot.post', input: PAGE } },
      }),
    }),
    { caller: gateway() },
  );
  const raw = await response.text();
  const message = JSON.parse(raw.match(/^data: (.*)$/m)?.[1] ?? raw) as { result: ToolCallResult };
  expect(message.result.content.map((b) => b.type)).toEqual(['image', 'text']);
});
