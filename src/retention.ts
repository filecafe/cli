import { ApiError, type ApiClient } from './api.ts';

/** What PATCH /api/v1/files/{id}/retention answers. */
export interface ChangedRetention {
  /** ISO 8601. */
  expires_at: string;
  /**
   * Whole days from upload to expires_at, rounded, or null when the server leaves it out. Not
   * necessarily the days asked for, since the server caps the expiry at the file's limit.
   */
  retention_days: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Files the server returns per page of GET /api/v1/files. */
const FILES_PER_PAGE = 50;

/** Stop paging after this many pages, in case a server never returns a short page. */
const MAX_FILE_PAGES = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** "1 day", "14 days". */
export function pluralDays(days: number): string {
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/**
 * Days to keep a file, from "3", "3d" or "3 days": a whole number of at least one, or an error
 * message. The upper limit comes from the server, so it is checked separately.
 */
export function parseRetentionDays(value: string): { days: number } | { error: string } {
  const match = /^\s*(\d+)\s*(?:d|days?)?\s*$/i.exec(value);
  const days = match ? Number(match[1]) : Number.NaN;

  if (!Number.isSafeInteger(days)) {
    return { error: `"${value}" is not a number of days. Use a whole number such as 3 or 3d.` };
  }

  if (days < 1) {
    return { error: 'Keep the file for at least one day.' };
  }

  return { days };
}

/** Whole days between upload and expiry, rounded like file.cafe does, or null when either is unknown. */
export function retentionDaysBetween(createdAt: string | null | undefined, expiresAt: string | null | undefined): number | null {
  const created = createdAt ? Date.parse(createdAt) : Number.NaN;
  const expires = expiresAt ? Date.parse(expiresAt) : Number.NaN;

  if (Number.isNaN(created) || Number.isNaN(expires)) {
    return null;
  }

  return Math.round((expires - created) / DAY_MS);
}

/** The message file.cafe gives for a retention period past a file's limit. */
export function overMaxMessage(maxDays: number): string {
  return `This file can be kept for at most ${pluralDays(maxDays)} from upload.`;
}

/**
 * Delete one of the account's files this many days from now. The server never sets it past the
 * file's max_retention_days after upload, so use the expires_at it returns.
 */
export async function changeFileRetention(client: ApiClient, fileId: string, days: number): Promise<ChangedRetention> {
  // A retry after a dropped connection only moves the expiry by the seconds in between, so it's safe.
  const data = await client.request<Partial<ChangedRetention>>(
    'PATCH',
    `/api/v1/files/${encodeURIComponent(fileId)}/retention`,
    { retention_days: days },
    { idempotent: true },
  );

  if (!data || typeof data.expires_at !== 'string') {
    throw new ApiError('Unexpected response when changing the file\'s expiry.', null);
  }

  return {
    expires_at: data.expires_at,
    retention_days: typeof data.retention_days === 'number' ? data.retention_days : null,
  };
}

/** Compare share links by address alone: scheme and host case, query, fragment and trailing slash don't matter. */
function shareKey(url: string): string | null {
  try {
    const parsed = new URL(url);

    return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function isShareUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) && shareKey(value) !== null;
}

/**
 * The ID of the account's file with this share link, searching its files newest first, or null
 * when none has it. Files that can still change expiry were uploaded recently, so this rarely
 * goes past the first page.
 */
export async function findFileIdByShareUrl(client: ApiClient, url: string): Promise<string | null> {
  const wanted = shareKey(url);

  for (let page = 1; wanted !== null && page <= MAX_FILE_PAGES; page++) {
    const response = await client.request<unknown>('GET', `/api/v1/files?page=${page}`, undefined, { idempotent: true });

    if (!Array.isArray(response)) {
      throw new ApiError('Unexpected response when listing your files.', null);
    }

    for (const file of response) {
      if (file && typeof file === 'object' && typeof file.id === 'string' && typeof file.url === 'string' && shareKey(file.url) === wanted) {
        return file.id;
      }
    }

    if (response.length < FILES_PER_PAGE) {
      break;
    }
  }

  return null;
}
