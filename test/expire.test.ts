import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { expireCommand } from '../src/commands/expire.ts';
import { describeExpiry, uploadCommand } from '../src/commands/upload.ts';
import { describeFileRetention, whoamiCommand } from '../src/commands/whoami.ts';
import { parseRetentionDays, retentionDaysBetween } from '../src/retention.ts';
import { BASE, bodyJson, createTestContext, json, mockFetch, stored, tempFile, type Handler, withBatchUploads } from './helpers.ts';

const FILE_ID = '9d3c3f8e-5a8b-4c1e-9f0a-2b7d6e4c1a90';
// Midday UTC, so the dates are the same in every time zone the tests run in.
const CREATED_AT = '2026-12-08T12:00:00+00:00';
const DEFAULT_EXPIRY = '2026-12-15T12:00:00+00:00';

function account(overrides: Record<string, unknown> = {}) {
  return json(200, {
    data: {
      name: 'Ada',
      email: 'ada@example.com',
      email_verified: true,
      file_retention: { default_days: 7, max_days: 14 },
      ...overrides,
    },
  });
}

function retentionChanged(days: number) {
  const expires = new Date(Date.parse(CREATED_AT) + days * 24 * 60 * 60 * 1000).toISOString().replace('.000Z', '+00:00');

  return json(200, { data: { expires_at: expires, retention_days: days } });
}

interface ServerOptions {
  account?: () => Response;
  retention?: (days: number, id: string) => Response;
  maxRetentionDays?: number;
}

/** A fake file.cafe for a free account: uploads are kept 7 days and can be kept up to 14. */
function server(options: ServerOptions = {}): Handler {
  return withBatchUploads(async (call) => {
    if (call.method === 'GET' && call.url === `${BASE}/api/v1/account`) {
      return (options.account ?? account)();
    }

    if (call.method === 'POST' && call.url === `${BASE}/api/v1/uploads`) {
      const body = (await bodyJson(call.body)) as { filename: string };

      return json(201, { data: { id: `id-${body.filename}`, url: `https://upload.file.cafe/${body.filename}`, headers: {} } });
    }

    if (call.method === 'PUT' && call.url.startsWith('https://upload.file.cafe/')) {
      return stored();
    }

    const completed = /\/api\/v1\/uploads\/id-(.+)$/.exec(call.url);

    if (call.method === 'PUT' && completed) {
      const filename = decodeURIComponent(completed[1] ?? '');

      return json(201, {
        data: {
          id: `id-${filename}`,
          filename,
          password_protected: false,
          size: 5,
          created_at: CREATED_AT,
          expires_at: DEFAULT_EXPIRY,
          max_retention_days: options.maxRetentionDays ?? 14,
          url: `${BASE}/f/${filename}`,
        },
      });
    }

    const retention = /\/api\/v1\/files\/([^/]+)\/retention$/.exec(call.url);

    if (call.method === 'PATCH' && retention) {
      const { retention_days: days } = (await bodyJson(call.body)) as { retention_days: number };

      return (options.retention ?? retentionChanged)(days, decodeURIComponent(retention[1] ?? ''));
    }

    throw new Error(`Unexpected ${call.method} ${call.url}`);
  });
}

describe('filecafe upload --expires', () => {
  it('checks the account, uploads, then sets each file to expire that many days after upload', async () => {
    const { fetch, calls } = mockFetch(server());
    const { context, stdout, stderr } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });
    const first = await tempFile('one.txt', 'hello');
    const second = await tempFile('two.txt', 'world');

    assert.equal(await uploadCommand([first, second], { json: true, expires: '3d' }, {}, context), 0);

    assert.equal(calls[0]?.url, `${BASE}/api/v1/account`);
    const patches = calls.filter((call) => call.method === 'PATCH');
    assert.deepEqual(
      patches.map((call) => call.url),
      [`${BASE}/api/v1/files/id-one.txt/retention`, `${BASE}/api/v1/files/id-two.txt/retention`],
    );
    assert.deepEqual(await bodyJson(patches[0]?.body), { retention_days: 3 });
    assert.equal(patches[0]?.headers.authorization, 'Bearer t');

    const results = JSON.parse(stdout()) as Record<string, unknown>[];
    assert.deepEqual(results[0], {
      file: first,
      ok: true,
      id: 'id-one.txt',
      filename: 'one.txt',
      size: 5,
      url: `${BASE}/f/one.txt`,
      password_protected: false,
      created_at: CREATED_AT,
      expires_at: '2026-12-11T12:00:00+00:00',
      max_retention_days: 14,
    });
    assert.equal(stderr(), '');
  });

  it('shows the chosen expiry in the terminal summary', async () => {
    const { fetch } = mockFetch(server());
    let out = '';
    const { context, stderr } = await createTestContext(fetch, {
      env: { FILECAFE_TOKEN: 't', NO_COLOR: '1' },
      stdout: { isTTY: true, write: (chunk: string) => (out += chunk) },
    });

    assert.equal(await uploadCommand([await tempFile('one.txt', 'hello')], { expires: '1' }, {}, context), 0);
    assert.match(out, /Expires: December 9th 2026 \(1 day after upload\)\n$/);
    assert.doesNotMatch(stderr(), /filecafe expire/);
  });

  for (const [value, message] of [
    ['abc', /Invalid --expires: "abc" is not a number of days/],
    ['0', /Invalid --expires: Keep the file for at least one day/],
    ['2.5', /not a number of days/],
  ] as const) {
    it(`rejects --expires ${value} before making any request`, async () => {
      const { fetch, calls } = mockFetch(server());
      const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

      await assert.rejects(uploadCommand([await tempFile('one.txt', 'hello')], { expires: value }, {}, context), message);
      assert.equal(calls.length, 0);
    });
  }

  it("refuses more days than the account's limit before uploading anything", async () => {
    const { fetch, calls } = mockFetch(server({ account: () => account({ file_retention: { default_days: 7, max_days: 10 } }) }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(
      uploadCommand([await tempFile('one.txt', 'hello')], { expires: '11d' }, {}, context),
      { message: 'Invalid --expires: files can be kept for at most 10 days from upload.' },
    );
    assert.deepEqual(calls.map((call) => call.url), [`${BASE}/api/v1/account`]);
  });

  it('refuses --expires on a paid plan, whose files never expire', async () => {
    const { fetch, calls } = mockFetch(server({ account: () => account({ file_retention: null }) }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(
      uploadCommand([await tempFile('one.txt', 'hello')], { expires: '3' }, {}, context),
      /Files do not expire while your subscription is active\. Upload without --expires\./,
    );
    assert.equal(calls.length, 1);
  });

  it('refuses --expires for an unverified account', async () => {
    const { fetch, calls } = mockFetch(server({ account: () => account({ email_verified: false }) }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(uploadCommand([await tempFile('one.txt', 'hello')], { expires: '3' }, {}, context), /Verify your email/);
    assert.equal(calls.length, 1);
  });

  it('refuses --expires on a server that does not support choosing expiry', async () => {
    const { fetch } = mockFetch(server({ account: () => json(200, { data: { name: 'Ada', email: 'ada@example.com', email_verified: true } }) }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(
      uploadCommand([await tempFile('one.txt', 'hello')], { expires: '3' }, {}, context),
      /does not support choosing how long files are kept/,
    );
  });

  it("keeps a file's share link but exits 1 when its expiry can't be changed", async () => {
    const { fetch } = mockFetch(
      server({
        retention: () =>
          json(422, {
            message: "This file's expiry can no longer be changed.",
            errors: { retention_days: ["This file's expiry can no longer be changed."] },
          }),
      }),
    );
    const { context, stdout, stderr } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });
    const file = await tempFile('one.txt', 'hello');

    assert.equal(await uploadCommand([file], { expires: '3' }, {}, context), 1);
    assert.equal(stdout(), `${BASE}/f/one.txt\n`);
    assert.equal(
      stderr(),
      `${file}: uploaded, but its expiry was not changed: This file's expiry can no longer be changed.\n`,
    );
  });

  it("checks each file's own max_retention_days from the upload response", async () => {
    const { fetch, calls } = mockFetch(server({ maxRetentionDays: 5 }));
    const { context, stdout } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await uploadCommand([await tempFile('one.txt', 'hello')], { json: true, expires: '9' }, {}, context), 1);
    assert.equal(calls.filter((call) => call.method === 'PATCH').length, 0);

    const [result] = JSON.parse(stdout()) as Record<string, unknown>[];
    assert.equal(result?.ok, true);
    assert.equal(result?.expires_at, DEFAULT_EXPIRY);
    assert.equal(result?.expiry_error, 'This file can be kept for at most 5 days from upload.');
  });
});

describe('upload expiry summary', () => {
  it('says how many days after upload a file is deleted, and how to keep it longer', async () => {
    const { fetch, calls } = mockFetch(server());
    let out = '';
    const { context, stderr } = await createTestContext(fetch, {
      env: { FILECAFE_TOKEN: 't', NO_COLOR: '1' },
      stdout: { isTTY: true, write: (chunk: string) => (out += chunk) },
    });

    assert.equal(await uploadCommand([await tempFile('one.txt', 'hello')], {}, {}, context), 0);
    assert.match(out, /Expires: December 15th 2026 \(7 days after upload\)\n$/);
    assert.equal(stderr(), `\nKeep it up to 14 days from upload with: filecafe expire ${BASE}/f/one.txt 14d\n`);
    assert.ok(calls.every((call) => !call.url.endsWith('/api/v1/account')));
  });

  it('does not suggest keeping files longer when they are already kept as long as allowed', async () => {
    const { fetch } = mockFetch(server({ maxRetentionDays: 7 }));
    const { context, stderr } = await createTestContext(fetch, {
      env: { FILECAFE_TOKEN: 't', NO_COLOR: '1' },
      stdout: { isTTY: true, write: () => {} },
    });

    assert.equal(await uploadCommand([await tempFile('one.txt', 'hello')], {}, {}, context), 0);
    assert.equal(stderr(), '');
  });

  it('describes expiry dates', () => {
    assert.equal(describeExpiry(null, CREATED_AT), 'Never');
    assert.equal(describeExpiry(DEFAULT_EXPIRY), 'December 15th 2026');
    assert.equal(describeExpiry(DEFAULT_EXPIRY, CREATED_AT), 'December 15th 2026 (7 days after upload)');
  });
});

describe('filecafe expire', () => {
  it("changes a file's expiry by ID", async () => {
    const { fetch, calls } = mockFetch(server());
    let out = '';
    const { context } = await createTestContext(fetch, {
      env: { FILECAFE_TOKEN: 't', NO_COLOR: '1' },
      stdout: { isTTY: true, write: (chunk: string) => (out += chunk) },
    });

    assert.equal(await expireCommand(FILE_ID, '14d', {}, {}, context), 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, 'PATCH');
    assert.equal(calls[0]?.url, `${BASE}/api/v1/files/${FILE_ID}/retention`);
    assert.deepEqual(await bodyJson(calls[0]?.body), { retention_days: 14 });
    assert.equal(out, 'Expires December 22nd 2026 (14 days after upload)\n');
  });

  it('prints JSON with --json and the bare expiry date when piped', async () => {
    const { fetch } = mockFetch(server());
    const piped = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await expireCommand(FILE_ID, '3', {}, {}, piped.context), 0);
    assert.equal(piped.stdout(), '2026-12-11T12:00:00+00:00\n');

    const asJson = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await expireCommand(FILE_ID, '3', { json: true }, {}, asJson.context), 0);
    assert.deepEqual(JSON.parse(asJson.stdout()), { id: FILE_ID, expires_at: '2026-12-11T12:00:00+00:00', retention_days: 3 });
  });

  it('shows the expiry the server set, which can be capped at the limit after upload', async () => {
    // Asked for 7 days, 10 days after upload: the server stops at the 14-day limit.
    const capped = () => json(200, { data: { expires_at: '2026-12-22T12:00:00+00:00', retention_days: 14 } });
    const { fetch } = mockFetch(server({ retention: capped }));
    let out = '';
    const { context } = await createTestContext(fetch, {
      env: { FILECAFE_TOKEN: 't', NO_COLOR: '1' },
      stdout: { isTTY: true, write: (chunk: string) => (out += chunk) },
    });

    assert.equal(await expireCommand(FILE_ID, '7', {}, {}, context), 0);
    assert.equal(out, 'Expires December 22nd 2026 (14 days after upload)\n');

    const asJson = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await expireCommand(FILE_ID, '7', { json: true }, {}, asJson.context), 0);
    assert.deepEqual(JSON.parse(asJson.stdout()), { id: FILE_ID, expires_at: '2026-12-22T12:00:00+00:00', retention_days: 14 });
  });

  it("doesn't mistake the days asked for as the days after upload", async () => {
    const { fetch } = mockFetch(server({ retention: () => json(200, { data: { expires_at: '2026-12-12T12:00:00+00:00' } }) }));
    let out = '';
    const { context } = await createTestContext(fetch, {
      env: { FILECAFE_TOKEN: 't', NO_COLOR: '1' },
      stdout: { isTTY: true, write: (chunk: string) => (out += chunk) },
    });

    assert.equal(await expireCommand(FILE_ID, '1', {}, {}, context), 0);
    assert.equal(out, 'Expires December 12th 2026\n');
  });

  it("finds a file by its share URL in the account's files", async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({ id: `other-${i}`, url: `${BASE}/other${i}.png` }));
    const page2 = [{ id: FILE_ID, url: `${BASE}/9e54VITGmPY.png` }];
    const base = server();
    const { fetch, calls } = mockFetch((call) => {
      if (call.method === 'GET' && call.url === `${BASE}/api/v1/files?page=1`) {
        return json(200, { data: page1, meta: { current_page: 1, last_page: 2 } });
      }

      if (call.method === 'GET' && call.url === `${BASE}/api/v1/files?page=2`) {
        return json(200, { data: page2, meta: { current_page: 2, last_page: 2 } });
      }

      return base(call);
    });
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await expireCommand('HTTPS://FILE.CAFE/9e54VITGmPY.png/', '3', {}, {}, context), 0);
    assert.equal(calls.at(-1)?.url, `${BASE}/api/v1/files/${FILE_ID}/retention`);
  });

  it("fails when no file in the account has that share URL", async () => {
    const { fetch, calls } = mockFetch(() => json(200, { data: [], meta: { current_page: 1, last_page: 1 } }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(
      expireCommand(`${BASE}/nope.png`, '3', {}, {}, context),
      { message: `${BASE}/nope.png: No such file in your account, or it has already expired.` },
    );
    assert.equal(calls.length, 1);
  });

  it('explains a 404 as a file that is not yours or already expired', async () => {
    const { fetch } = mockFetch(() => json(404, { message: 'Not Found.' }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(expireCommand(FILE_ID, '3', {}, {}, context), {
      message: `${FILE_ID}: No such file in your account, or it has already expired.`,
    });
  });

  for (const message of [
    'This file can be kept for at most 14 days from upload.',
    "This file's expiry can no longer be changed.",
    'Files do not expire while your subscription is active.',
  ]) {
    it(`shows the server's reason when it refuses: ${message}`, async () => {
      const { fetch } = mockFetch(() => json(422, { message, errors: { retention_days: [message] } }));
      const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

      await assert.rejects(expireCommand(FILE_ID, '30', {}, {}, context), { name: 'ApiError', message });
    });
  }

  it('shows why an unverified account is refused', async () => {
    const { fetch } = mockFetch(() => json(403, { message: 'Your email address is not verified.' }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(expireCommand(FILE_ID, '3', {}, {}, context), { message: 'Your email address is not verified.' });
  });

  it('points to login when the token is rejected', async () => {
    const { fetch } = mockFetch(() => json(401, { message: 'Unauthenticated.' }));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(expireCommand(FILE_ID, '3', {}, {}, context), /Authentication failed.*filecafe login/);
  });

  it('retries after being rate limited', async () => {
    let attempts = 0;
    const { fetch } = mockFetch((call) => (++attempts === 1 ? json(429, { message: 'Too Many Attempts.' }, { 'Retry-After': '2' }) : server()(call)));
    const { context, waits } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await expireCommand(FILE_ID, '3', {}, {}, context), 0);
    assert.deepEqual(waits, [2000]);
  });

  it('checks its arguments before making any request', async () => {
    const { fetch, calls } = mockFetch(server());
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    await assert.rejects(expireCommand(FILE_ID, 'soon', {}, {}, context), /"soon" is not a number of days/);
    await assert.rejects(expireCommand(FILE_ID, '0d', {}, {}, context), /at least one day/);
    await assert.rejects(expireCommand('report.pdf', '3', {}, {}, context), /not a file ID or share URL/);
    assert.equal(calls.length, 0);
  });
});

describe('retention helpers', () => {
  it('parses days as a whole number, with or without a "d" or "days" suffix', () => {
    assert.deepEqual(parseRetentionDays('3'), { days: 3 });
    assert.deepEqual(parseRetentionDays('14d'), { days: 14 });
    assert.deepEqual(parseRetentionDays(' 7 days '), { days: 7 });
    assert.deepEqual(parseRetentionDays('1 day'), { days: 1 });
    assert.ok('error' in parseRetentionDays('-1'));
    assert.ok('error' in parseRetentionDays('3w'));
    assert.ok('error' in parseRetentionDays(''));
  });

  it('counts days between upload and expiry like file.cafe does', () => {
    assert.equal(retentionDaysBetween(CREATED_AT, DEFAULT_EXPIRY), 7);
    assert.equal(retentionDaysBetween(CREATED_AT, '2026-12-15T15:00:00+00:00'), 7);
    assert.equal(retentionDaysBetween(undefined, DEFAULT_EXPIRY), null);
    assert.equal(retentionDaysBetween(CREATED_AT, null), null);
  });
});

describe('filecafe whoami file retention', () => {
  it('prints file_retention and email_verified with --json', async () => {
    const { fetch, calls } = mockFetch(() => account());
    const { context, stdout } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await whoamiCommand({ json: true }, {}, context), 0);
    assert.equal(calls[0]?.url, `${BASE}/api/v1/account`);
    assert.deepEqual(JSON.parse(stdout()), {
      name: 'Ada',
      email: 'ada@example.com',
      email_verified: true,
      file_retention: { default_days: 7, max_days: 14 },
      url: BASE,
      token_source: 'env',
    });
  });

  it('says how long uploads are kept', async () => {
    const { fetch } = mockFetch(() => account({ file_retention: { default_days: 5, max_days: 21 } }));
    const { context, stdout, stderr } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await whoamiCommand({}, {}, context), 0);
    assert.equal(stdout(), `Logged in to ${BASE} as Ada (ada@example.com)\n`);
    assert.match(stderr(), /New uploads are kept 5 days\. Keep one up to 21 days from upload/);
  });

  it('works before the email address is verified', async () => {
    const { fetch } = mockFetch(() => account({ email_verified: false }));
    const { context, stderr } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    assert.equal(await whoamiCommand({}, {}, context), 0);
    assert.match(stderr(), /not verified/);
  });

  it('describes paid and fixed retention', () => {
    assert.equal(describeFileRetention(null), 'Files are kept until you delete them.');
    assert.equal(describeFileRetention({ default_days: 7, max_days: 7 }), 'New uploads are kept 7 days.');
  });
});
