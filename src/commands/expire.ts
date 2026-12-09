import { ApiError } from '../api.ts';
import { CliError, type Context } from '../context.ts';
import { changeFileRetention, findFileIdByShareUrl, isShareUrl, isUuid, parseRetentionDays, pluralDays } from '../retention.ts';
import { requireSession, type GlobalOptions } from '../session.ts';
import { colorsFor } from '../terminal.ts';
import { formatExpiry } from './upload.ts';

export interface ExpireOptions {
  json?: boolean;
}

const NOT_FOUND = 'No such file in your account, or it has already expired.';

/** Delete one of the account's files this many days from now, up to its limit after upload. */
export async function expireCommand(
  file: string,
  daysArgument: string,
  options: ExpireOptions,
  globals: GlobalOptions,
  context: Context,
): Promise<number> {
  const parsed = parseRetentionDays(daysArgument);

  if ('error' in parsed) {
    throw new CliError(parsed.error);
  }

  const target = file.trim();

  if (!isUuid(target) && !isShareUrl(target)) {
    throw new CliError(`"${file}" is not a file ID or share URL. Pass the "id" or "url" that upload printed.`);
  }

  const notice = (message: string) => context.stderr.write(`${message}\n`);
  const { client } = await requireSession(context, globals, notice);
  let id = target;

  if (!isUuid(target)) {
    const found = await findFileIdByShareUrl(client, target);

    if (found === null) {
      throw new CliError(`${target}: ${NOT_FOUND}`);
    }

    id = found;
  }

  let changed;

  try {
    changed = await changeFileRetention(client, id, parsed.days);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new CliError(`${target}: ${NOT_FOUND}`);
    }

    throw error;
  }

  if (options.json) {
    context.stdout.write(`${JSON.stringify({ id, expires_at: changed.expires_at, retention_days: changed.retention_days }, null, 2)}\n`);
  } else if (context.stdout.isTTY) {
    const out = colorsFor(context.stdout, context.env);

    const afterUpload = changed.retention_days === null ? '' : ` ${out.gray(`(${pluralDays(changed.retention_days)} after upload)`)}`;

    context.stdout.write(`${out.green('Expires')} ${formatExpiry(changed.expires_at)}${afterUpload}\n`);
  } else {
    context.stdout.write(`${changed.expires_at}\n`);
  }

  return 0;
}
