import type { OperationMeta } from '@upapi/sdk';
import type { ToolCallResult } from './tools.js';

/**
 * Tool results for the operations that return a FILE.
 *
 * Until 2026-12-26 a screenshot reached Claude and ChatGPT as its base64 inside a text block: a
 * hundred thousand characters nobody can look at, for 20 units. Now the file is asked for as a
 * link (`output: "url"`: the gateway stores it, signs a link for an hour, and takes no units when it
 * cannot), and a picture small enough for a tool result is attached as an MCP image as well.
 *
 * The link always comes along: a client that shows no images (OpenAI's documentation does not say
 * what ChatGPT does with one) still has something the user can open.
 */
type FileOperation = {
  /** The operation's base64 field, never put in a text block. */
  field: string;
  /** What the note calls the file. */
  noun: string;
  /** Set for pictures: the image types a client can show, by the response's `format`. */
  imageTypes?: Readonly<Record<string, string>>;
  /** What the operation returns to an assistant, in place of the REST description. */
  description: string;
  /** Inputs that mean something else to an assistant than to a REST caller. */
  inputs?: Readonly<Record<string, { default?: unknown; description: string }>>;
  /** The inputs the operation runs with, from what the assistant asked for. */
  withDefaults?: (asked: Record<string, unknown>) => Record<string, unknown>;
};

export const FILE_OPERATIONS: Readonly<Record<string, FileOperation>> = {
  'screenshot.post': {
    field: 'image',
    noun: 'picture',
    imageTypes: { png: 'image/png', jpeg: 'image/jpeg' },
    description:
      'Take a screenshot of any public web page in headless Chromium: the viewport or the full page, with a configurable viewport size, wait strategy and settle delay. Returns the picture and a link to it that works for one hour.',
    inputs: {
      format: {
        default: 'jpeg',
        description:
          "Image encoding: 'jpeg' (default) is small enough to come back as a picture; 'png' is lossless and sharper for text, but often too big and then comes back as a link only (e.g. jpeg).",
      },
      quality: {
        description:
          'JPEG encoder quality, 1-100 (default 60). Rejected when format is png (e.g. 60).',
      },
    },
    // A PNG of a photo-heavy page is far over the limit below; a JPEG of it often is not. `quality`
    // is refused with png, so it is filled in for a JPEG only.
    withDefaults: (asked) => {
      const format = asked['format'] ?? 'jpeg';
      return format === 'jpeg' ? { quality: 60, ...asked, format } : asked;
    },
  },
  'html-to-pdf.post': {
    field: 'pdf',
    noun: 'PDF',
    description:
      'Render a public web page or a raw HTML document to a print-quality PDF with headless Chromium: paper size, orientation, margins, scale and page ranges included. Returns a link to the PDF that works for one hour.',
  },
};

/**
 * Longest base64 attached to a result. Claude's connector documentation gives about 150,000
 * characters for a whole tool result (read 2026-12-26) and does not say that images are exempt,
 * so the picture leaves room for the text beside it.
 */
export const MAX_ATTACHED_BASE64_CHARS = 120_000;
const MAX_ATTACHED_BYTES = (MAX_ATTACHED_BASE64_CHARS * 3) / 4;

/** Reading our own stored file back. Past this the link alone is the better answer. */
const PICTURE_READ_TIMEOUT_MS = 8_000;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The operation's input with the file asked for as a link, whatever `output` the assistant sent. */
export function linkInput(file: FileOperation, input: unknown): Record<string, unknown> {
  const asked = asRecord(input);
  return { ...(file.withDefaults?.(asked) ?? asked), output: 'url' };
}

/** The operation as an assistant should read it: no `output` to choose, and what really comes back. */
export function describeFileOperation(op: OperationMeta, file: FileOperation): OperationMeta {
  const { output: _output, ...properties } = asRecord(op.inputSchema['properties']);
  for (const [name, words] of Object.entries(file.inputs ?? {})) {
    properties[name] = { ...asRecord(properties[name]), ...words };
  }
  return { ...op, description: file.description, inputSchema: { ...op.inputSchema, properties } };
}

/** The stored picture as base64, or null when it is too big to attach or cannot be read. */
async function readPicture(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(PICTURE_READ_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length > 0 && bytes.length <= MAX_ATTACHED_BYTES ? bytes.toString('base64') : null;
  } catch (err) {
    // The link still answers the call. Never the URL: its signature opens the file.
    const reason = err instanceof Error ? err.name : 'unknown';
    console.error(`[upapi:mcp-picture-not-attached] reason=${reason}`);
    return null;
  }
}

export type FileResultOptions = { attachPictures?: boolean; fetchImpl?: typeof fetch };

/** Render a file operation's answer: a link always, a picture when it fits. */
export async function renderFileAnswer(
  slug: string,
  file: FileOperation,
  answer: unknown,
  { attachPictures = true, fetchImpl = fetch }: FileResultOptions = {},
): Promise<ToolCallResult> {
  const { [file.field]: _bytes, ...facts } = asRecord(answer);
  const fileUrl = facts['fileUrl'];
  if (typeof fileUrl !== 'string') {
    throw Object.assign(new Error(`The ${file.noun} came back without a link (${slug}).`), {
      code: 'UPSTREAM_INVALID_RESPONSE',
    });
  }

  const mimeType = attachPictures ? file.imageTypes?.[String(facts['format'])] : undefined;
  const tooBig = Number(facts['bytes']) > MAX_ATTACHED_BYTES;
  const data = mimeType && !tooBig ? await readPicture(fileUrl, fetchImpl) : null;

  const link = `\`fileUrl\` opens the ${file.noun} until \`fileUrlExpiresAt\``;
  const note = data
    ? `The ${file.noun} is attached, and ${link}. Give the user that link if they cannot see it.`
    : `${link}. Give the user that link.`;
  return {
    content: [
      ...(data && mimeType ? [{ type: 'image' as const, data, mimeType }] : []),
      { type: 'text' as const, text: JSON.stringify({ ...facts, note }, null, 2) },
    ],
  };
}
