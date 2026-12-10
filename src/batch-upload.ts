import { ApiError, apiErrorMessage, type ApiClient, type FetchLike } from './api.ts';
import type { ImageVariants } from './previews.ts';
import {
  isRecord,
  openFile,
  startFields,
  transferFile,
  type CompletedUpload,
  type StartedUpload,
  type UploadOptions,
} from './upload.ts';

/** The most files file.cafe starts, or completes, in one request. */
export const MAX_BATCH_FILES = 50;

/**
 * Uploads expire two hours after they start unless renewed, so files are only started together while
 * they can all be sent long before then: files from BATCH_FILE_MAX_BYTES up start on their own, and a
 * batch holds at most MAX_BATCH_BYTES. The same limits as the website's.
 */
export const BATCH_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const MAX_BATCH_BYTES = 256 * 1024 * 1024;

/** Files transferred at the same time; each multipart file also sends its parts in parallel. */
const DEFAULT_FILE_CONCURRENCY = 4;

export interface BatchFile {
  path: string;
  filename: string;
  size: number;
  mimeType: string;
  variants?: ImageVariants;
}

export type BatchOutcome = { ok: true; upload: CompletedUpload } | { ok: false; error: Error };

export interface BatchUploadOptions {
  client: ApiClient;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  files: BatchFile[];
  collectionId?: string;
  /** Parallel part uploads per multipart file. */
  concurrency?: number;
  fileConcurrency?: number;
  maxPartRetries?: number;
  partTimeoutMs?: number;
  /** Called with each change in bytes sent, negative when a failed attempt takes its bytes back. */
  onBytes?: (bytes: number) => void;
  /** Called once per file, as soon as it is published or has failed. */
  onSettled: (index: number, outcome: BatchOutcome) => void;
}

/**
 * Split files into the batches uploadBatch() takes, keeping their order: at most MAX_BATCH_FILES
 * files and MAX_BATCH_BYTES bytes each, and a file from BATCH_FILE_MAX_BYTES up in a batch of its own.
 */
export function planBatches<T extends { size: number }>(files: T[]): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let bytes = 0;

  for (const file of files) {
    const alone = file.size >= BATCH_FILE_MAX_BYTES || current.some((entry) => entry.size >= BATCH_FILE_MAX_BYTES);

    if (current.length > 0 && (alone || current.length >= MAX_BATCH_FILES || bytes + file.size > MAX_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }

    current.push(file);
    bytes += file.size;
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

/** The first message of each field, as the batch endpoints give them for one file. */
function fileError(errors: unknown): ApiError {
  return new ApiError(apiErrorMessage(422, { errors: isRecord(errors) ? errors : {} }), 422);
}

type BatchEntry<T> = { data: T } | { errors: Record<string, string> };

function entriesFrom<T>(response: unknown, count: number, action: string): BatchEntry<T>[] {
  if (!Array.isArray(response) || response.length !== count || !response.every((entry) => isRecord(entry) && ('data' in entry || 'errors' in entry))) {
    throw new ApiError(`Unexpected response when ${action} the uploads.`, null);
  }

  return response as BatchEntry<T>[];
}

/** Whether file.cafe answered as a server from before batch uploads would. */
function isMissingEndpoint(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 405);
}

/**
 * Upload up to MAX_BATCH_FILES files with one request to start them all and as few as possible to
 * complete them: each file's bytes go up as soon as a transfer slot is free, and the files that
 * finished are completed together while the others keep transferring. One file failing never stops
 * the others.
 *
 * Resolves false, having settled nothing, when file.cafe has no batch endpoints yet, so the caller
 * can upload the files one by one instead.
 */
export async function uploadBatch(options: BatchUploadOptions): Promise<boolean> {
  const { client, files } = options;
  const uploads: UploadOptions[] = files.map((file) => ({
    client,
    fetch: options.fetch,
    sleep: options.sleep,
    now: options.now,
    path: file.path,
    filename: file.filename,
    size: file.size,
    mimeType: file.mimeType,
    variants: file.variants,
    concurrency: options.concurrency,
    maxPartRetries: options.maxPartRetries,
    partTimeoutMs: options.partTimeoutMs,
  }));
  const settled = new Set<number>();
  const settle = (index: number, outcome: BatchOutcome) => {
    if (!settled.has(index)) {
      settled.add(index);
      options.onSettled(index, outcome);
    }
  };
  const fail = (index: number, error: unknown) =>
    settle(index, { ok: false, error: error instanceof Error ? error : new Error(String(error)) });

  let started: (StartedUpload | null)[];

  try {
    started = await startAll(client, uploads, options.collectionId, fail);
  } catch (error) {
    if (isMissingEndpoint(error)) {
      return false;
    }

    uploads.forEach((_, index) => fail(index, error));

    return true;
  }

  const startedAt = (options.now ?? Date.now)();
  const completer = createCompleter(client, settle, fail);
  const queue = started.flatMap((upload, index) => (upload ? [index] : []));
  let next = 0;

  const transferNext = async (): Promise<void> => {
    while (next < queue.length) {
      const index = queue[next++] as number;
      const upload = uploads[index] as UploadOptions;
      let sent = 0;

      try {
        const blob = await openFile(upload);

        await transferFile(
          {
            ...upload,
            onProgress: (uploaded) => {
              options.onBytes?.(uploaded - sent);
              sent = uploaded;
            },
          },
          started[index] as StartedUpload,
          blob,
          startedAt,
        );
        completer.add(index, (started[index] as StartedUpload).id);
      } catch (error) {
        options.onBytes?.(-sent);
        fail(index, error);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(options.fileConcurrency ?? DEFAULT_FILE_CONCURRENCY, queue.length)) }, transferNext),
  );
  await completer.done();

  return true;
}

/**
 * Start every file in one request. A file refused only once its previews were counted is started
 * again without them, since previews never make an upload fail. Files refused for good are settled
 * as failed and come back as null.
 */
async function startAll(
  client: ApiClient,
  uploads: UploadOptions[],
  collectionId: string | undefined,
  fail: (index: number, error: unknown) => void,
): Promise<(StartedUpload | null)[]> {
  const fields = uploads.map(startFields);
  const start = async (indexes: number[], withPreviews: boolean) =>
    entriesFrom<StartedUpload>(
      await client.request<unknown>('POST', '/api/v1/uploads/batch', {
        ...(collectionId ? { collection_id: collectionId } : {}),
        files: indexes.map((index) => {
          const { fields: file, previewFields } = fields[index] as ReturnType<typeof startFields>;

          return withPreviews ? { ...file, ...previewFields } : file;
        }),
      }),
      indexes.length,
      'starting',
    );

  const entries = await start(
    uploads.map((_, index) => index),
    true,
  );
  const retry = entries.flatMap((entry, index) =>
    'errors' in entry && Object.keys(fields[index]?.previewFields ?? {}).length > 0 ? [index] : [],
  );

  if (retry.length > 0) {
    try {
      (await start(retry, false)).forEach((entry, position) => {
        entries[retry[position] as number] = entry;
      });
    } catch {
      // The first answer's reasons stand.
    }
  }

  return entries.map((entry, index) => {
    if ('data' in entry) {
      return entry.data;
    }

    fail(index, fileError(entry.errors));

    return null;
  });
}

/**
 * Completes transferred files in batches: a file that finishes while no completion is in flight is
 * completed straight away, and files that finish meanwhile wait for it and go together in the next.
 */
function createCompleter(
  client: ApiClient,
  settle: (index: number, outcome: BatchOutcome) => void,
  fail: (index: number, error: unknown) => void,
) {
  let waiting: { index: number; id: string }[] = [];
  let running: Promise<void> | null = null;

  const flush = async (): Promise<void> => {
    while (waiting.length > 0) {
      const batch = waiting.slice(0, MAX_BATCH_FILES);
      waiting = waiting.slice(batch.length);

      try {
        const entries = entriesFrom<CompletedUpload>(
          await client.request<unknown>('PUT', '/api/v1/uploads/batch', { uploads: batch.map(({ id }) => ({ id })) }, { idempotent: true }),
          batch.length,
          'completing',
        );

        entries.forEach((entry, position) => {
          const { index } = batch[position] as { index: number };

          if ('data' in entry) {
            settle(index, { ok: true, upload: entry.data });
          } else {
            fail(index, fileError(entry.errors));
          }
        });
      } catch (error) {
        batch.forEach(({ index }) => fail(index, error));
      }
    }
  };

  const kick = () => {
    running ??= flush().finally(() => {
      running = null;

      // A file that finished just as the last completion ended still needs one.
      if (waiting.length > 0) {
        kick();
      }
    });
  };

  return {
    add(index: number, id: string) {
      waiting.push({ index, id });
      kick();
    },
    async done() {
      while (running) {
        await running;
      }
    },
  };
}
