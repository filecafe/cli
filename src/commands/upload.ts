import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { ApiError, fetchAccount, type ApiClient } from '../api.ts';
import { createCollection, CollectionIncompleteError, validateCollectionName, type Collection } from '../collections.ts';
import { CliError, type Context } from '../context.ts';
import { guessMimeType } from '../mime.ts';
import { drawPreviews, isPreviewImage, noVariants, type ImageVariants } from '../previews.ts';
import {
  changeFileRetention,
  isUuid,
  overMaxMessage,
  parseRetentionDays,
  pluralDays,
  retentionDaysBetween,
} from '../retention.ts';
import { requireSession, type GlobalOptions } from '../session.ts';
import { colorsFor, styledUrl } from '../terminal.ts';
import { planBatches, uploadBatch, type BatchOutcome } from '../batch-upload.ts';
import { uploadFile, type CompletedUpload } from '../upload.ts';

export interface UploadCommandOptions {
  collection?: string;
  /** Name of a collection to create from the uploaded files. */
  newCollection?: string;
  /** Days to keep each file from upload, e.g. "3" or "3d", instead of the account's default. */
  expires?: string;
  json?: boolean;
  quiet?: boolean;
  /** False (--no-previews) uploads photos without drawing previews. */
  previews?: boolean;
  /** Parallel part uploads per file. */
  concurrency?: number;
}

export type UploadResult =
  | {
      file: string;
      ok: true;
      id: string;
      filename: string;
      size: number;
      url: string | null;
      password_protected: boolean;
      created_at?: string;
      expires_at?: string | null;
      max_retention_days?: number;
      /** Why --expires could not be applied; the file is uploaded and keeps its default expiry. */
      expiry_error?: string;
    }
  | { file: string; ok: false; error: string };
const MAX_FILENAME_LENGTH = 255;

/** The name sent to the server: a basename without slashes or control characters, at most 255 characters. */
export function uploadFilename(path: string): string {
  let name = basename(path).replace(/[\u0000-\u001f\u007f\\/]/g, '_').trim();

  if (!name || name === '.' || name === '..') {
    name = 'file';
  }

  const characters = Array.from(name);

  if (characters.length <= MAX_FILENAME_LENGTH) {
    return name;
  }

  const extension = Array.from(extname(name));
  const keep = extension.length > 0 && extension.length <= 16 ? extension : [];

  return characters.slice(0, MAX_FILENAME_LENGTH - keep.length).join('') + keep.join('');
}

/**
 * When a file is deleted: "Never", or "November 7th 2026 (7 days after upload)" when the upload
 * time is known.
 */
export function describeExpiry(expiresAt: string | null, createdAt?: string | null): string {
  if (expiresAt === null) {
    return 'Never';
  }

  const days = retentionDaysBetween(createdAt, expiresAt);

  return days === null ? formatExpiry(expiresAt) : `${formatExpiry(expiresAt)} (${pluralDays(days)} after upload)`;
}

/** "November 7th 2026", in the local time zone. */
export function formatExpiry(iso: string): string {
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) {
    return iso;
  }

  const day = date.getDate();
  const suffixes: Partial<Record<Intl.LDMLPluralRule, string>> = { one: 'st', two: 'nd', few: 'rd' };
  const suffix = suffixes[new Intl.PluralRules('en-US', { type: 'ordinal' }).select(day)] ?? 'th';
  const month = date.toLocaleString('en-US', { month: 'long' });

  return `${month} ${day}${suffix} ${date.getFullYear()}`;
}

export function collectionSummary(collection: Collection, url: string, color: ReturnType<typeof colorsFor>): string {
  const files = `${collection.files_count} ${collection.files_count === 1 ? 'file' : 'files'}`;

  return [
    `${color.green('Created collection')} ${color.bold(collection.name)}`,
    `${color.gray('URL:')}     ${url}`,
    `${color.gray('Files:')}   ${files}`,
    `${color.gray('ID:')}      ${collection.id}`,
    '',
  ].join('\n');
}

function summary(
  result: { filename: string; size: number; created_at?: string; expires_at?: string | null },
  url: string,
  color: ReturnType<typeof colorsFor>,
): string {
  const lines = [
    `${color.green('Successfully uploaded')} ${color.bold(result.filename)}`,
    `${color.gray('URL:')}     ${url}`,
    `${color.gray('Size:')}    ${formatBytes(result.size)}`,
  ];

  if (result.expires_at !== undefined) {
    lines.push(`${color.gray('Expires:')} ${describeExpiry(result.expires_at, result.created_at)}`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }

  return unit === 0 ? `${value} ${units[unit]}` : `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

interface ValidFile {
  file: string;
  size: number;
}

async function validateFile(file: string): Promise<ValidFile | { file: string; error: string }> {
  try {
    const stats = await stat(file);

    if (stats.isDirectory()) {
      return { file, error: 'Is a directory. Only regular files can be uploaded.' };
    }

    if (!stats.isFile()) {
      return { file, error: 'Not a regular file.' };
    }

    return { file, size: stats.size };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === 'ENOENT') {
      return { file, error: 'No such file.' };
    }

    if (code === 'EACCES' || code === 'EPERM') {
      return { file, error: 'Permission denied.' };
    }

    return { file, error: (error as Error).message };
  }
}

/**
 * Previews for the file at `index`: none for other files, indexes past the end, or with
 * --no-previews / FILECAFE_NO_PREVIEWS. Drawing never rejects.
 */
function createPreviewDrawer(files: ValidFile[], options: UploadCommandOptions, context: Context, debug?: (message: string) => void) {
  const enabled = options.previews !== false && !context.env.FILECAFE_NO_PREVIEWS;

  const photoAt = (index: number) => {
    const entry = files[index];

    if (!enabled || !entry) {
      return null;
    }

    const mimeType = guessMimeType(uploadFilename(entry.file));

    return isPreviewImage(mimeType, entry.size) ? { path: entry.file, size: entry.size, mimeType } : null;
  };

  return {
    willDraw: (index: number): boolean => photoAt(index) !== null,
    draw(index: number): Promise<ImageVariants> {
      const photo = photoAt(index);

      return photo ? drawPreviews({ ...photo, loadImageLibrary: context.loadImageLibrary, debug }) : Promise.resolve(noVariants);
    },
  };
}

function createProgress(context: Context, enabled: boolean) {
  let active = false;

  return {
    update(line: string) {
      if (!enabled) {
        return;
      }

      active = true;
      context.stderr.write(`\r\u001b[2K${line}`);
    },
    clear() {
      if (enabled && active) {
        context.stderr.write('\r\u001b[2K');
        active = false;
      }
    },
  };
}

export async function uploadCommand(
  files: string[],
  options: UploadCommandOptions,
  globals: GlobalOptions,
  context: Context,
): Promise<number> {
  if (options.collection !== undefined && !isUuid(options.collection)) {
    throw new CliError(`Invalid --collection "${options.collection}". Expected a collection UUID.`);
  }

  let newCollectionName: string | undefined;

  if (options.newCollection !== undefined) {
    if (options.collection !== undefined) {
      throw new CliError('Use either --collection or --new-collection, not both.');
    }

    const checked = validateCollectionName(options.newCollection);

    if ('error' in checked) {
      throw new CliError(`Invalid --new-collection: ${checked.error}`);
    }

    newCollectionName = checked.name;
  }

  let expiresDays: number | undefined;

  if (options.expires !== undefined) {
    const parsed = parseRetentionDays(options.expires);

    if ('error' in parsed) {
      throw new CliError(`Invalid --expires: ${parsed.error}`);
    }

    expiresDays = parsed.days;
  }

  if (files.length === 0) {
    throw new CliError('No files given. Usage: filecafe upload <files...>');
  }

  const showProgress = Boolean(context.stderr.isTTY) && !options.json && !options.quiet;
  // Share URLs on stdout are never colored, so piping or copying them stays clean.
  const err = colorsFor(context.stderr, context.env);
  // People at a terminal get a summary per file; scripts and agents reading a pipe get bare URLs.
  const showSummary = Boolean(context.stdout.isTTY) && !options.quiet;
  const out = colorsFor(context.stdout, context.env);
  let summaries = 0;
  const progress = createProgress(context, showProgress);
  const notice = (message: string) => {
    if (!options.quiet) {
      progress.clear();
      context.stderr.write(`${message}\n`);
    }
  };

  const { client } = await requireSession(context, globals, notice);

  if (expiresDays !== undefined) {
    await checkExpiresAllowed(client, expiresDays);
  }

  const checked = await Promise.all(files.map(validateFile));
  const invalid = checked.filter((entry): entry is { file: string; error: string } => 'error' in entry);
  const results: UploadResult[] = [];
  let collection: Collection | null = null;
  let collectionError: string | null = null;
  // With --new-collection, scripts reading a pipe get the collection's URL instead of each file's.
  const printFileUrls = newCollectionName === undefined || showSummary;

  if (invalid.length > 0) {
    // Fail fast: nothing is uploaded unless every input is a readable regular file.
    for (const entry of checked) {
      results.push({
        file: entry.file,
        ok: false,
        error: 'error' in entry ? entry.error : 'Skipped because another input file is invalid; nothing was uploaded.',
      });
    }
  } else {
    const valid = checked as ValidFile[];
    const debug = context.env.FILECAFE_DEBUG ? (message: string) => notice(`Debug: ${message}`) : undefined;
    const previews = createPreviewDrawer(valid, options, context, debug);
    const settled = valid.map(() => deferred<UploadResult>());
    let fatal: string | null = null;

    /** Record a file's outcome, applying --expires to an uploaded one first. */
    const settle = (index: number, outcome: BatchOutcome) => {
      const { file } = valid[index] as ValidFile;

      if (!outcome.ok) {
        const error = outcome.error.message;

        // A bad token or unverified account will fail every remaining file the same way.
        if (outcome.error instanceof ApiError && outcome.error.isFatal) {
          fatal ??= error;
        }

        settled[index]?.resolve({ file, ok: false, error });

        return;
      }

      const result = uploadedResult(file, outcome.upload);

      settled[index]?.resolve(expiresDays === undefined ? result : applyExpiry(client, result, expiresDays));
    };

    /** The pre-batch way, and the only one for a single file: start, send and complete each file on its own. */
    const uploadOne = async (index: number, variants: ImageVariants) => {
      const { file, size } = valid[index] as ValidFile;
      const filename = uploadFilename(file);
      let lastDrawn = -Infinity;

      if (fatal !== null) {
        settle(index, { ok: false, error: new Error(fatal) });

        return;
      }

      progress.update(`Uploading ${err.bold(filename)} (${formatBytes(size)})...`);

      try {
        const upload = await uploadFile({
          client,
          fetch: context.fetch,
          sleep: context.sleep,
          path: file,
          filename,
          size,
          mimeType: guessMimeType(filename),
          collectionId: options.collection,
          variants,
          concurrency: options.concurrency,
          now: context.now,
          onProgress: (uploaded, total) => {
            // Bytes arrive in small chunks; redraw at most every 100 ms, and always at the end.
            if (uploaded < total && context.now() - lastDrawn < 100) {
              return;
            }

            lastDrawn = context.now();

            if (uploaded > 0 && total > 0) {
              const percent = Math.floor((uploaded / total) * 100);
              progress.update(
                `Uploading ${err.bold(filename)}  ${err.cyan(`${percent}%`)} (${formatBytes(uploaded)} / ${formatBytes(total)})`,
              );
            }
          },
        });

        if (expiresDays !== undefined) {
          progress.update(`Setting ${err.bold(filename)} to expire ${pluralDays(expiresDays)} after upload...`);
        }

        settle(index, { ok: true, upload });
        await settled[index]?.promise;
      } catch (error) {
        settle(index, { ok: false, error: error instanceof Error ? error : new Error(String(error)) });
      } finally {
        progress.clear();
      }
    };

    const indexes = valid.map((_, index) => index);
    const uploading = (async () => {
      try {
        if (valid.length === 1) {
          if (previews.willDraw(0)) {
            progress.update(`Drawing previews for ${err.bold(uploadFilename(valid[0]?.file ?? ''))}...`);
          }

          await uploadOne(0, await previews.draw(0));

          return;
        }

        await uploadInBatches(indexes, previews, uploadOne);
      } catch (error) {
        // Never leave a file without an outcome: the results below wait for every one.
        for (const index of indexes) {
          settle(index, { ok: false, error: error instanceof Error ? error : new Error(String(error)) });
        }
      }
    })();

    /**
     * Several files start and complete together, a batch at a time, while the next batch's previews
     * are drawn; each file's bytes go up in parallel with a few others.
     */
    async function uploadInBatches(
      all: number[],
      drawer: ReturnType<typeof createPreviewDrawer>,
      one: (index: number, variants: ImageVariants) => Promise<void>,
    ) {
      const batches = planBatches(all.map((index) => ({ index, size: (valid[index] as ValidFile).size })));
      const totalBytes = valid.reduce((total, entry) => total + entry.size, 0);
      const draw = async (batch: { index: number }[] | undefined) => {
        const variants: ImageVariants[] = [];

        for (const { index } of batch ?? []) {
          variants.push(await drawer.draw(index));
        }

        return variants;
      };
      let batchesSupported = true;
      let sentBytes = 0;
      let lastDrawn = -Infinity;
      let nextVariants = draw(batches[0]);

      for (const [position, batch] of batches.entries()) {
        if (fatal !== null) {
          for (const { index } of batch) {
            settle(index, { ok: false, error: new Error(fatal) });
          }

          continue;
        }

        const photos = batch.filter(({ index }) => drawer.willDraw(index)).length;

        if (photos > 0) {
          progress.update(`Drawing previews for ${photos} ${photos === 1 ? 'photo' : 'photos'}...`);
        }

        const variants = await nextVariants;
        // The next batch's photos are drawn while this one uploads.
        nextVariants = draw(batches[position + 1]);

        if (batchesSupported) {
          progress.update(`Uploading ${valid.length} files (${formatBytes(totalBytes)})...`);
          batchesSupported = await uploadBatch({
            client,
            fetch: context.fetch,
            sleep: context.sleep,
            now: context.now,
            collectionId: options.collection,
            concurrency: options.concurrency,
            files: batch.map(({ index }, position) => {
              const { file, size } = valid[index] as ValidFile;
              const filename = uploadFilename(file);

              return { path: file, filename, size, mimeType: guessMimeType(filename), variants: variants[position] };
            }),
            onBytes: (bytes) => {
              sentBytes += bytes;

              // Redraw at most every 100 ms, and always at the end.
              if (sentBytes < totalBytes && context.now() - lastDrawn < 100) {
                return;
              }

              lastDrawn = context.now();
              const percent = totalBytes > 0 ? Math.floor((sentBytes / totalBytes) * 100) : 100;
              progress.update(
                `Uploading ${valid.length} files  ${err.cyan(`${percent}%`)} (${formatBytes(sentBytes)} / ${formatBytes(totalBytes)})`,
              );
            },
            onSettled: (position, outcome) => settle((batch[position] as { index: number }).index, outcome),
          });

          if (batchesSupported) {
            continue;
          }
        }

        // An older file.cafe without batch uploads.
        for (const [position, { index }] of batch.entries()) {
          await one(index, variants[position] ?? noVariants);
        }
      }
    }

    for (const [index, { file }] of valid.entries()) {
      const result = await (settled[index] as Deferred<UploadResult>).promise;

      results.push(result);

      if (!options.json) {
        progress.clear();

        if (result.ok && result.expiry_error !== undefined) {
          context.stderr.write(`${err.yellow(`${file}:`)} uploaded, but its expiry was not changed: ${result.expiry_error}\n`);
        }

        if (result.ok && result.url && showSummary) {
          context.stdout.write(`${summaries++ > 0 ? '\n' : ''}${summary(result, styledUrl(context.stdout, context.env, result.url), out)}`);
        } else if (result.ok && result.url) {
          if (printFileUrls) {
            context.stdout.write(`${result.url}\n`);
          }
        } else if (result.ok) {
          context.stderr.write(
            `${err.yellow(`${file}:`)} uploaded (id ${result.id}), but the server returned no share link.\n`,
          );
        } else {
          context.stderr.write(`${err.red(`${file}:`)} ${result.error}\n`);
        }
      }
    }

    await uploading;
    progress.clear();
  }

  if (newCollectionName !== undefined && invalid.length === 0) {
    const uploadedIds = results.flatMap((result) => (result.ok ? [result.id] : []));

    if (uploadedIds.length === 0) {
      collectionError = 'No files were uploaded, so the collection was not created.';
    } else {
      progress.update(`Creating collection ${err.bold(newCollectionName)}...`);

      try {
        collection = await createCollection(client, newCollectionName, uploadedIds);
      } catch (error) {
        if (error instanceof CollectionIncompleteError) {
          collection = error.collection;
        }

        collectionError = error instanceof Error ? error.message : String(error);
      } finally {
        progress.clear();
      }
    }

    if (!options.json) {
      if (collection && showSummary) {
        context.stdout.write(`${summaries > 0 ? '\n' : ''}${collectionSummary(collection, styledUrl(context.stdout, context.env, collection.url), out)}`);
      } else if (collection) {
        context.stdout.write(`${collection.url}\n`);
      }

      if (collectionError !== null) {
        context.stderr.write(`${err.red('Collection:')} ${collectionError}\n`);
      } else if (results.some((result) => !result.ok)) {
        context.stderr.write(`${err.yellow('Collection:')} created without the files that failed to upload.\n`);
      }
    }
  }

  if (options.json && newCollectionName !== undefined) {
    const output = {
      collection,
      ...(collectionError !== null && { collection_error: collectionError }),
      files: results,
    };
    context.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else if (options.json) {
    context.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  } else if (invalid.length > 0) {
    for (const entry of invalid) {
      context.stderr.write(`${err.red(`${entry.file}:`)} ${entry.error}\n`);
    }

    context.stderr.write(`${err.red('Nothing was uploaded.')}\n`);
  }

  if (showSummary && !options.json && expiresDays === undefined) {
    printKeepLongerHint(results, context);
  }

  return results.every((result) => result.ok && result.expiry_error === undefined) && collectionError === null ? 0 : 1;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | Promise<T>) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | Promise<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

function uploadedResult(file: string, completed: CompletedUpload): Extract<UploadResult, { ok: true }> {
  return {
    file,
    ok: true,
    id: completed.id,
    filename: completed.filename,
    size: completed.size,
    url: completed.url ?? null,
    password_protected: Boolean(completed.password_protected),
    ...(typeof completed.created_at === 'string' && { created_at: completed.created_at }),
    ...(completed.expires_at !== undefined && { expires_at: completed.expires_at }),
    ...(typeof completed.max_retention_days === 'number' && { max_retention_days: completed.max_retention_days }),
  };
}

/**
 * Refuse --expires before uploading anything when the account can't use it: a paid plan keeps
 * files until they are deleted, an unverified account can't change expiry, and no file may be
 * kept longer than the account's limit.
 */
async function checkExpiresAllowed(client: ApiClient, days: number): Promise<void> {
  const account = await fetchAccount(client);

  if (!account.email_verified) {
    throw new CliError('Verify your email address on file.cafe before choosing how long files are kept.');
  }

  if (account.file_retention === undefined) {
    throw new CliError(`${client.baseUrl} does not support choosing how long files are kept. Upload without --expires.`);
  }

  if (account.file_retention === null) {
    throw new CliError('Files do not expire while your subscription is active. Upload without --expires.');
  }

  if (days > account.file_retention.max_days) {
    throw new CliError(`Invalid --expires: files can be kept for at most ${pluralDays(account.file_retention.max_days)} from upload.`);
  }
}

/** Change an uploaded file's expiry; a failure is recorded on the result, which stays uploaded. */
async function applyExpiry(
  client: ApiClient,
  result: Extract<UploadResult, { ok: true }>,
  days: number,
): Promise<Extract<UploadResult, { ok: true }>> {
  if (result.max_retention_days !== undefined && days > result.max_retention_days) {
    return { ...result, expiry_error: overMaxMessage(result.max_retention_days) };
  }

  try {
    const changed = await changeFileRetention(client, result.id, days);

    return { ...result, expires_at: changed.expires_at };
  } catch (error) {
    return { ...result, expiry_error: error instanceof Error ? error.message : String(error) };
  }
}

/** In a terminal, say how to keep uploads longer when the account allows it. */
function printKeepLongerHint(results: UploadResult[], context: Context): void {
  const extendable = results.flatMap((result) => {
    if (!result.ok || !result.url || !result.expires_at || result.max_retention_days === undefined) {
      return [];
    }

    const days = retentionDaysBetween(result.created_at, result.expires_at);

    return days !== null && days < result.max_retention_days ? [{ url: result.url, max: result.max_retention_days }] : [];
  });

  const first = extendable[0];

  if (!first) {
    return;
  }

  const max = Math.max(...extendable.map((entry) => entry.max));
  const target = extendable.length === 1 ? first.url : '<url>';
  const err = colorsFor(context.stderr, context.env);

  context.stderr.write(
    `\n${err.gray(`Keep ${extendable.length === 1 ? 'it' : 'them'} up to ${pluralDays(max)} from upload with: filecafe expire ${target} ${max}d`)}\n`,
  );
}
