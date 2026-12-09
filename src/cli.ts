#!/usr/bin/env node
import { Command } from 'commander';
import { ApiError } from './api.ts';
import { collectionsCommand, createCollectionCommand } from './commands/collections.ts';
import { expireCommand } from './commands/expire.ts';
import { loginCommand } from './commands/login.ts';
import { logoutCommand } from './commands/logout.ts';
import { upgradeCommand } from './commands/upgrade.ts';
import { uploadCommand, type UploadCommandOptions } from './commands/upload.ts';
import { whoamiCommand } from './commands/whoami.ts';
import { CliError, createDefaultContext, type Context } from './context.ts';
import type { GlobalOptions } from './session.ts';
import { colorsFor } from './terminal.ts';
import { startUpdateCheck } from './update-check.ts';
import { VERSION } from './version.ts';

const MAIN_EXAMPLES = `
Examples:
  $ filecafe login                          # log in via your browser (one time)
  $ filecafe upload report.pdf              # shows the share URL, size and expiry date
  $ filecafe upload a.png b.mp4 --json      # machine-readable results (for scripts and AI agents)
  $ filecafe upload ./build.zip | pbcopy    # copy the share URL to the clipboard
  $ filecafe upload *.png --new-collection "Screenshots"   # share several files on one page
  $ filecafe upload notes.txt --expires 3d  # delete it 3 days after upload instead of your default
  $ filecafe expire <url> 3d                # change when an uploaded file is deleted
  $ filecafe collections                    # list your collections and their IDs
  $ filecafe collections create "Inbox"     # an empty collection to upload into with --collection
  $ FILECAFE_TOKEN=... npx filecafe upload notes.txt --json   # CI / headless
  $ filecafe upgrade                        # install the latest version

Environment:
  FILECAFE_TOKEN   API token; takes precedence over the saved login
  FILECAFE_URL     Site URL (default: https://file.cafe)
  FILECAFE_NO_UPDATE_CHECK   Set to turn off the new-version check (NO_UPDATE_NOTIFIER works too)
  FILECAFE_NO_PREVIEWS       Set to upload photos without drawing previews (same as upload --no-previews)

Exit codes: 0 on success, 1 on any failure. Errors and progress go to stderr.
`;

const UPLOAD_EXAMPLES = `
Output:
  Terminal: a summary per file (share URL, size, expiry date).
  Piped or --quiet: one share URL per line on stdout, in the order the files were given.
  --json:  a JSON array on stdout with one object per input file:
             {"file": "a.png", "ok": true, "id": "...", "filename": "a.png", "size": 1234,
              "url": "https://file.cafe/...", "password_protected": false,
              "created_at": "2026-12-08T12:00:00+00:00", "expires_at": "2026-12-15T12:00:00+00:00",
              "max_retention_days": 14}
             {"file": "b.png", "ok": false, "error": "No such file."}
           "expires_at" is null when the file never expires (paid plans).
  Exit code is 0 if every file uploaded, 1 if any failed.

  Files are deleted a number of days after upload set by your account (paid plans keep them until
  deleted); "filecafe whoami" shows how long. --expires <days> deletes each file that many days
  after it uploads instead, from 1 day up to your account's limit. If it can't be applied to an
  uploaded file, the file keeps the default, its JSON result gets an "expiry_error", and the exit
  code is 1.

  Photos (JPEG, PNG, WebP, AVIF, GIF up to 32 MiB) get a thumbnail, tile and resized preview,
  drawn on this machine with the optional sharp package, like uploads from the website. Without
  sharp, or with --no-previews / FILECAFE_NO_PREVIEWS, they upload without previews.

  With --new-collection, the files are uploaded first, then one collection is created holding
  the ones that uploaded. Piped or --quiet output is just the collection's URL, and --json prints
  {"collection": {"id", "name", "url", "files_count", ...} or null, "files": [...as above]},
  plus "collection_error" if the collection could not be created. Exit code 1 if any file or
  the collection failed.

Examples:
  $ filecafe upload screenshot.png
  $ filecafe upload report.pdf data.csv --json
  $ filecafe upload video.mp4 --collection 0b6f9a2e-3c1d-4f7a-9e5b-2d8c4a1f6e3b
  $ filecafe upload shots/*.png --new-collection "Launch screenshots"
  $ filecafe upload build.zip --quiet | pbcopy
  $ filecafe upload draft.pdf --expires 1d   # deleted one day after upload
  $ FILECAFE_TOKEN=... filecafe upload logs.txt --json   # no saved login needed
`;

const LOGIN_EXAMPLES = `
Examples:
  $ filecafe login                                   # opens your browser to approve this device
  $ echo "$FILECAFE_TOKEN" | filecafe login --with-token
  $ filecafe login --url http://file-cafe.test       # log in to another file.cafe server

In CI you can skip login entirely and set FILECAFE_TOKEN instead.
`;

async function execute(context: Context, action: () => Promise<number>, { quiet = false } = {}): Promise<void> {
  const printUpdateNotice = quiet ? async () => {} : startUpdateCheck(context);

  try {
    process.exitCode = await action();
  } catch (error) {
    const expected = error instanceof CliError || error instanceof ApiError;
    const label = expected ? 'Error:' : 'Unexpected error:';
    const message = error instanceof Error ? error.message : String(error);

    context.stderr.write(`${colorsFor(context.stderr, context.env).red(label)} ${message}\n`);

    if (context.env.FILECAFE_DEBUG && error instanceof Error && error.stack) {
      context.stderr.write(`${error.stack}\n`);
    }

    process.exitCode = 1;
  }

  await printUpdateNotice();
}

export function createProgram(context: Context): Command {
  const program = new Command();

  program
    .name('filecafe')
    .description('Upload files to file.cafe and get share links. Designed for AI coding agents, humans, and CI.')
    .version(VERSION, '-v, --version', 'print the version')
    .option('--url <url>', 'file.cafe site URL (env: FILECAFE_URL, default: https://file.cafe)')
    .helpOption('-h, --help', 'show help')
    .showHelpAfterError('(run "filecafe --help" for usage and examples)')
    .addHelpText('after', MAIN_EXAMPLES);

  const globals = (command: Command): GlobalOptions => command.optsWithGlobals<GlobalOptions>();

  program
    .command('login')
    .description('Log in via your browser, or save an existing API token')
    .option('--token <token>', 'save this API token instead of opening a browser (visible in shell history; prefer --with-token)')
    .option('--with-token', 'read the API token from standard input')
    .addHelpText('after', LOGIN_EXAMPLES)
    .action((options: { token?: string; withToken?: boolean }, command: Command) =>
      execute(context, () => loginCommand(options, globals(command), context)),
    );

  program
    .command('logout')
    .description('Revoke the saved login token on file.cafe and delete it from this machine (does not affect FILECAFE_TOKEN)')
    .addHelpText(
      'after',
      '\nThe token is revoked even if it was saved with "filecafe login --token", so don\'t log out\n' +
        'with a token that CI or another machine still uses.\n',
    )
    .action(() => execute(context, () => logoutCommand(context)));

  program
    .command('whoami')
    .description('Show the account you are logged in as')
    .option('--json', 'print {"name","email","email_verified","file_retention","url","token_source"} as JSON')
    .addHelpText('after', '\nExamples:\n  $ filecafe whoami\n  $ filecafe whoami --json\n')
    .action((options: { json?: boolean }, command: Command) =>
      execute(context, () => whoamiCommand(options, globals(command), context)),
    );

  program
    .command('upload')
    .description('Upload one or more files and print their share URLs')
    .argument('<files...>', 'files to upload (several upload together, a few at a time)')
    .option('--collection <uuid>', 'add the files to this existing collection (see "filecafe collections")')
    .option('--new-collection <name>', 'create a collection with this name holding the uploaded files')
    .option('--expires <days>', 'delete the files this many days after upload, e.g. 3 or 3d (up to your account\'s limit)')
    .option('--json', 'print a JSON array of per-file results on stdout')
    .option('-q, --quiet', 'no progress or notices on stderr (errors are still printed)')
    .option('--no-previews', "don't draw image previews for photos (env: FILECAFE_NO_PREVIEWS)")
    .addHelpText('after', UPLOAD_EXAMPLES)
    .action((files: string[], options: UploadCommandOptions, command: Command) =>
      execute(context, () => uploadCommand(files, options, globals(command), context), { quiet: options.quiet }),
    );

  const collections = program
    .command('collections')
    .description('List or create collections (upload --collection <id> adds files to one)');

  collections
    .command('list', { isDefault: true })
    .description('List your collections, newest first')
    .option('--json', 'print a JSON array of collections on stdout')
    .addHelpText(
      'after',
      '\nOutput:\n' +
        '  Terminal: name, file count, URL and ID per collection.\n' +
        '  Piped: one "id<TAB>name<TAB>url" line per collection.\n' +
        '  --json: [{"id", "name", "url", "files_count", "password_protected", "accepts_uploads", "created_at", "expires_at"}]\n' +
        '\nExamples:\n  $ filecafe collections\n  $ filecafe collections --json\n',
    )
    .action((options: { json?: boolean }, command: Command) =>
      execute(context, () => collectionsCommand(options, globals(command), context)),
    );

  collections
    .command('create')
    .description('Create an empty collection to upload into with upload --collection')
    .argument('<name>', 'the collection name (at most 120 characters)')
    .option('--json', 'print the new collection as JSON on stdout')
    .addHelpText(
      'after',
      '\nOutput:\n' +
        '  Terminal: the collection URL and ID.\n' +
        '  Piped: one "id<TAB>name<TAB>url" line.\n' +
        '  --json: {"id", "name", "url", "files_count", "password_protected", "accepts_uploads", "created_at", "expires_at"}\n' +
        '\nExamples:\n' +
        '  $ filecafe collections create "Inbox"\n' +
        '  $ id=$(filecafe collections create "Builds" | cut -f1)\n' +
        '  $ filecafe upload build.zip --collection "$id"\n',
    )
    .action((name: string, options: { json?: boolean }, command: Command) =>
      execute(context, () => createCollectionCommand(name, options, globals(command), context)),
    );

  program
    .command('expire')
    .description('Choose how many days from now one of your files is deleted')
    .argument('<file>', 'the file\'s share URL or ID (as printed by upload)')
    .argument('<days>', 'days from now to keep it, e.g. 3 or 3d')
    .option('--json', 'print {"id", "expires_at", "retention_days"} as JSON')
    .addHelpText(
      'after',
      '\nDays count from now, from 1 up to your account\'s limit ("filecafe whoami" shows it). A file is\n' +
        'never kept longer than that limit after its original upload, so a longer choice ends there, and\n' +
        'expiry can\'t be changed in the last day before that limit. Files on a paid plan never expire,\n' +
        'so they can\'t be changed.\n' +
        '\nOutput:\n' +
        '  Terminal: the new expiry date.\n' +
        '  Piped: the new expires_at (ISO 8601).\n' +
        '  --json: {"id", "expires_at", "retention_days"} (retention_days: whole days from upload to expires_at)\n' +
        '\nExamples:\n' +
        '  $ filecafe expire https://file.cafe/9e54VITGmPY.png 3d\n' +
        '  $ filecafe expire 9d3c3f8e-5a8b-4c1e-9f0a-2b7d6e4c1a90 1\n',
    )
    .action((file: string, days: string, options: { json?: boolean }, command: Command) =>
      execute(context, () => expireCommand(file, days, options, globals(command), context)),
    );

  program
    .command('upgrade')
    .description('Upgrade filecafe to the latest version with the package manager that installed it')
    // No update notice afterwards: it would name the version just installed.
    .action(() => execute(context, () => upgradeCommand(context), { quiet: true }));

  return program;
}

await createProgram(createDefaultContext()).parseAsync(process.argv);
