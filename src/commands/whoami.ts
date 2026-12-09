import { fetchAccount, type FileRetention } from '../api.ts';
import { CliError, type Context } from '../context.ts';
import { pluralDays } from '../retention.ts';
import { requireSession, type GlobalOptions } from '../session.ts';
import { colorsFor } from '../terminal.ts';

export interface WhoamiOptions {
  json?: boolean;
}

/** How long the account's uploads are kept, for people reading whoami. */
export function describeFileRetention(retention: FileRetention | null): string {
  if (retention === null) {
    return 'Files are kept until you delete them.';
  }

  const keep = `New uploads are kept ${pluralDays(retention.default_days)}.`;

  return retention.max_days > retention.default_days
    ? `${keep} Keep one up to ${pluralDays(retention.max_days)} from upload with upload --expires or filecafe expire.`
    : keep;
}

export async function whoamiCommand(options: WhoamiOptions, globals: GlobalOptions, context: Context): Promise<number> {
  const { client, settings } = await requireSession(context, globals);

  let account;

  try {
    account = await fetchAccount(client);
  } catch (error) {
    throw new CliError((error as Error).message);
  }

  if (options.json) {
    context.stdout.write(
      `${JSON.stringify({
        name: account.name,
        email: account.email,
        email_verified: account.email_verified,
        // null: files are kept until deleted. Left out when the server doesn't say.
        ...(account.file_retention !== undefined && { file_retention: account.file_retention }),
        url: settings.baseUrl,
        token_source: settings.tokenSource,
      })}\n`,
    );
  } else {
    const out = colorsFor(context.stdout, context.env);
    const err = colorsFor(context.stderr, context.env);

    context.stdout.write(`Logged in to ${settings.baseUrl} as ${out.bold(account.name)} (${account.email})\n`);

    if (!account.email_verified) {
      context.stderr.write(`${err.yellow('Note:')} your email address is not verified yet. Verify it on file.cafe to upload.\n`);
    } else if (account.file_retention !== undefined) {
      context.stderr.write(`${err.gray(describeFileRetention(account.file_retention))}\n`);
    }

    if (settings.tokenSource === 'env') {
      context.stderr.write(`${err.gray('(using FILECAFE_TOKEN)')}\n`);
    }
  }

  return 0;
}
