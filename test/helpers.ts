import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../src/context.ts';

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: RequestInit['body'];
}

export type Handler = (call: RecordedCall) => Response | Promise<Response>;

/** A fetch replacement that records every call and answers with `handler`. */
export function mockFetch(handler: Handler) {
  const calls: RecordedCall[] = [];

  const fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });

    const call: RecordedCall = {
      url: String(input),
      method: init.method ?? 'GET',
      headers,
      body: init.body,
    };
    calls.push(call);

    return handler(call);
  };

  return { fetch, calls };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** What the upload server answers once it has stored a part. */
export function stored(): Response {
  return new Response(null, { status: 204 });
}

export function text(status: number, message: string): Response {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain' } });
}

export async function bodyText(body: RequestInit['body']): Promise<string> {
  if (body instanceof Blob || body instanceof ReadableStream) {
    return new Response(body).text();
  }

  return typeof body === 'string' ? body : '';
}

export async function bodyJson(body: RequestInit['body']): Promise<unknown> {
  return JSON.parse(await bodyText(body));
}

export async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'filecafe-test-'));
}

export async function tempFile(name: string, contents: string): Promise<string> {
  const path = join(await tempDir(), name);
  await writeFile(path, contents);

  return path;
}

export function createSleep() {
  const waits: number[] = [];

  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

export interface TestContext {
  context: Context;
  stdout: () => string;
  stderr: () => string;
  waits: number[];
}

export async function createTestContext(
  fetch: Context['fetch'],
  overrides: Partial<Context> = {},
): Promise<TestContext> {
  let out = '';
  let err = '';
  const { sleep, waits } = createSleep();

  const context: Context = {
    env: {},
    platform: 'linux',
    homedir: await tempDir(),
    fetch,
    sleep,
    // Time only passes while the code under test sleeps.
    now: () => waits.reduce((total, ms) => total + ms, 0),
    stdout: { write: (chunk: string) => (out += chunk) },
    stderr: { write: (chunk: string) => (err += chunk) },
    stdin: { isTTY: true, async *[Symbol.asyncIterator]() {} },
    openBrowser: () => {},
    confirm: async () => false,
    run: async () => 0,
    capture: async () => null,
    realpath: async (path) => path,
    refreshInBackground: () => {},
    // Tests opt in to image previews by passing a loader; by default sharp is "not installed".
    loadImageLibrary: async () => {
      throw new Error('sharp is not available in tests');
    },
    scriptPath: '/usr/local/lib/node_modules/filecafe/dist/cli.js',
    userAgent: 'filecafe-cli/test',
    ...overrides,
  };

  return { context, stdout: () => out, stderr: () => err, waits };
}

export const BASE = 'https://file.cafe';

/**
 * Serve file.cafe's batch upload endpoints from a fake that answers single uploads: each file of a
 * batch start or completion goes to `handler` as its own request, and its answer becomes that
 * file's entry, as the server's batch endpoints do.
 */
export function withBatchUploads(handler: Handler): Handler {
  return async (call) => {
    const match = /^(.*)\/api\/v1\/uploads\/batch$/.exec(call.url);

    if (!match) {
      return handler(call);
    }

    const base = match[1] ?? '';
    const body = (await bodyJson(call.body)) as { collection_id?: string; files?: object[]; uploads?: { id: string }[] };
    const responses =
      call.method === 'POST'
        ? (body.files ?? []).map((file) =>
            handler({
              ...call,
              url: `${base}/api/v1/uploads`,
              body: JSON.stringify({ ...file, ...(body.collection_id && { collection_id: body.collection_id }) }),
            }),
          )
        : (body.uploads ?? []).map(({ id }) =>
            handler({ ...call, url: `${base}/api/v1/uploads/${encodeURIComponent(id)}`, body: undefined }),
          );
    const data = await Promise.all(
      responses.map(async (pending) => {
        const response = await pending;
        const answer = (await response.json()) as { data?: unknown; message?: string; errors?: Record<string, string[]> };

        if (response.ok) {
          return { data: answer.data };
        }

        const errors = answer.errors ?? { upload: [answer.message ?? `HTTP ${response.status}`] };

        return { errors: Object.fromEntries(Object.entries(errors).map(([field, messages]) => [field, messages[0]])) };
      }),
    );

    return json(200, { data });
  };
}
