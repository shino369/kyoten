/**
 * Tests for utils/redact.js — the secret rules shared by the audit logger
 * (redaction), memory writes (refusal), and memory export (scan).
 */
import {
  REDACTED,
  SECRET_RULE_NAMES,
  containsSecret,
  findSecrets,
  isSecretKey,
  redactSecrets,
} from '../redact.js';

// Fake secrets are assembled at runtime so secret scanners don't flag this file.
const FAKE = {
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  awsSts: 'ASIA' + 'ABCDEFGHIJKLMNOP',
  ghp: 'gh' + 'p_' + 'a'.repeat(36),
  ghPat: 'github' + '_pat_' + 'b'.repeat(30),
  sk: 'sk' + '-ant-' + 'c'.repeat(30),
  stripe: 'sk' + '_live_' + 'd'.repeat(24),
  google: 'AI' + 'za' + 'e'.repeat(35),
  gitlab: 'gl' + 'pat-' + 'f'.repeat(24),
  npm: 'np' + 'm_' + 'g'.repeat(30),
  hf: 'h' + 'f_' + 'h'.repeat(30),
  slack: 'xo' + 'xb-' + '1234567890-abc',
  slackWebhook:
    'https://hooks.slack.com/services/' +
    'T00000000/B00000000/' +
    'x'.repeat(24),
  jwt: 'ey' + 'JhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_nature-1',
  pem:
    '-----BEGIN RSA PRIVATE' +
    ' KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE' +
    ' KEY-----',
};

describe('redact', () => {
  describe('redactSecrets', () => {
    test.each([
      ['AWS access key', `key ${FAKE.aws} end`],
      ['AWS STS key', `key ${FAKE.awsSts} end`],
      ['GitHub token', `token ${FAKE.ghp}`],
      ['GitHub fine-grained PAT', `pat ${FAKE.ghPat}`],
      ['sk- API key', `curl -H x ${FAKE.sk}`],
      ['Stripe key', `stripe ${FAKE.stripe}`],
      ['Google API key', `gcp ${FAKE.google}`],
      ['GitLab PAT', `gitlab ${FAKE.gitlab}`],
      ['npm token', `npm ${FAKE.npm}`],
      ['Hugging Face token', `hf ${FAKE.hf}`],
      ['Slack token', `slack ${FAKE.slack}`],
      ['Slack webhook', `hook ${FAKE.slackWebhook}`],
      ['JWT', `jwt ${FAKE.jwt}`],
    ])('should redact %s', (_label, text) => {
      const result = redactSecrets(text);

      expect(result).toContain(REDACTED);
      for (const secret of Object.values(FAKE)) {
        expect(result).not.toContain(secret);
      }
    });

    test('should redact a Bearer token but keep the scheme', () => {
      expect(redactSecrets('Authorization: Bearer abc.def-123')).toBe(
        `Authorization: Bearer ${REDACTED}`
      );
    });

    test('should redact Basic auth headers without touching ordinary text', () => {
      expect(redactSecrets('Authorization: Basic dXNlcjpwYXNz')).toBe(
        `Authorization: Basic ${REDACTED}`
      );
      expect(redactSecrets('basic settings and Basic auth docs')).toBe(
        'basic settings and Basic auth docs'
      );
    });

    test('should redact URL credentials without touching scp-style git URLs', () => {
      expect(
        redactSecrets('https://user:s3cr3t@api.deepseek.com/anthropic')
      ).toBe(`https://${REDACTED}@api.deepseek.com/anthropic`);
      expect(redactSecrets('git@github.com:shino369/kyoten.git')).toBe(
        'git@github.com:shino369/kyoten.git'
      );
    });

    test.each([
      'https://calendar.example.invalid?invite=reader@example.invalid',
      'https://example.invalid#contact=user@example.invalid',
    ])('should keep %s, whose @ is after the authority', (url) => {
      expect(redactSecrets(url)).toBe(url);
      expect(containsSecret(url)).toBe(false);
    });

    test('should redact only the userinfo of a URL with a query', () => {
      expect(
        redactSecrets(
          'https://user:pass@api.example.invalid/v1?invite=reader@example.invalid'
        )
      ).toBe(
        `https://${REDACTED}@api.example.invalid/v1?invite=reader@example.invalid`
      );
    });

    test('should redact a whole PEM private key block', () => {
      expect(redactSecrets(`before\n${FAKE.pem}\nafter`)).toBe(
        'before\n[REDACTED PRIVATE KEY]\nafter'
      );
    });

    test('should redact a PEM block with escaped newlines, as in a JSON key file', () => {
      const json = `{"private_key": "${FAKE.pem.replace(/\n/g, '\\n')}\\n"}`;

      expect(redactSecrets(json)).toBe(
        '{"private_key": "[REDACTED PRIVATE KEY]\\n"}'
      );
    });

    test('should redact an unterminated PEM block to the end', () => {
      const truncated = FAKE.pem.slice(0, 40);

      expect(redactSecrets(`x ${truncated}`)).toBe('x [REDACTED PRIVATE KEY]');
    });

    test.each([
      ['GITHUB_TOKEN=abc123 pnpm x', `GITHUB_TOKEN=${REDACTED} pnpm x`],
      ['export DB_PASSWORD="hunter 2"', `export DB_PASSWORD=${REDACTED}`],
      ["api_key: 'secret value'", `api_key: ${REDACTED}`],
      ['AWS_SECRET_ACCESS_KEY = xyz', `AWS_SECRET_ACCESS_KEY = ${REDACTED}`],
      ['deepseek_apikey=foo', `deepseek_apikey=${REDACTED}`],
      ['PASSWORD=$ecret', `PASSWORD=${REDACTED}`],
      ['API_KEY=$Secret1', `API_KEY=${REDACTED}`],
      ['{"api_key": "short-token"}', `{"api_key": ${REDACTED}}`],
      ['{"password": "hunter2"}', `{"password": ${REDACTED}}`],
      ["{'client_secret': 'xyz'}", `{'client_secret': ${REDACTED}}`],
    ])('should keep the name and redact the value in %s', (input, expected) => {
      expect(redactSecrets(input)).toBe(expected);
    });

    test.each([
      ['an env reference', 'GH_TOKEN=$GITHUB_TOKEN gh pr list'],
      ['a quoted env reference', 'export API_KEY="$DEEPSEEK_API_KEY"'],
      ['a braced env reference', 'GH_TOKEN=${GITHUB_TOKEN} gh api'],
      [
        'a command substitution',
        'GH_TOKEN=$(gh auth token --user someone) gh repo view',
      ],
      ['a placeholder', 'GITHUB_TOKEN=<your token> pnpm x'],
      ['an already redacted value', `GITHUB_TOKEN=${REDACTED} pnpm x`],
    ])('should keep %s, which is not a secret value', (_label, text) => {
      expect(redactSecrets(text)).toBe(text);
    });

    test('should find an assignment inside an ordinary quoted value', () => {
      const input = 'label="TOKEN=sample"';
      expect(redactSecrets(input)).toBe(`label="TOKEN=${REDACTED}`);
      expect(findSecrets(input)).toEqual(['secret-assignment']);
      expect(containsSecret(input)).toBe(true);
    });

    test('should keep repeated keywords without a separator and detect the next assignment', () => {
      const prefix = 'TOKEN___'.repeat(2048);
      expect(findSecrets(prefix)).toEqual([]);
      expect(containsSecret(prefix)).toBe(false);
      expect(redactSecrets(`${prefix} Mixed_ApIKey_Name='a b'`)).toBe(
        `${prefix} Mixed_ApIKey_Name=${REDACTED}`
      );
    });

    test('should leave ordinary text unchanged', () => {
      const text = 'git status && pnpm test -- --coverage';

      expect(redactSecrets(text)).toBe(text);
    });

    test('should be idempotent', () => {
      const text = `A=${FAKE.ghp} Bearer tok Authorization: Basic dXNlcjpwYXNz https://u:p@example.com {"api_key": "short"} ${FAKE.pem} TOKEN=x`;

      const once = redactSecrets(text);

      expect(redactSecrets(once)).toBe(once);
    });

    test('should redact every occurrence on repeated calls', () => {
      const text = `${FAKE.aws} and ${FAKE.aws}`;

      expect(redactSecrets(text)).toBe(`${REDACTED} and ${REDACTED}`);
      expect(redactSecrets(text)).toBe(`${REDACTED} and ${REDACTED}`);
    });
  });

  describe('findSecrets', () => {
    test.each([
      ['private-key', FAKE.pem],
      ['bearer-token', 'Authorization: Bearer abc.def-123'],
      ['basic-auth', 'Authorization: Basic dXNlcjpwYXNz'],
      ['url-credentials', 'https://user:pass@api.example.com/v1'],
      ['secret-assignment', 'DB_PASSWORD=hunter2'],
      ['aws-access-key', FAKE.aws],
      ['github-token', FAKE.ghp],
      ['github-pat', FAKE.ghPat],
      ['api-key', FAKE.sk],
      ['slack-token', FAKE.slack],
      ['jwt', FAKE.jwt],
    ])('should report the %s rule', (rule, text) => {
      expect(findSecrets(`note: ${text}`)).toContain(rule);
    });

    test('should list each matching rule once, in rule order', () => {
      const text = `${FAKE.aws} GITHUB_TOKEN=${FAKE.ghp} ${FAKE.aws}`;

      expect(findSecrets(text)).toEqual([
        'secret-assignment',
        'aws-access-key',
        'github-token',
      ]);
    });

    test('should report nothing for a note that only names a secret', () => {
      const note =
        'GITHUB_TOKEN in the environment is the company account; use ' +
        'GH_TOKEN=$(gh auth token --user someone) gh … for personal repos.';

      expect(findSecrets(note)).toEqual([]);
    });

    test('should report nothing for redacted text', () => {
      const text = `A=${FAKE.ghp} Bearer tok ${FAKE.pem} ${FAKE.jwt}`;

      expect(findSecrets(redactSecrets(text))).toEqual([]);
    });

    test('should give the same answer on repeated calls', () => {
      expect(findSecrets(FAKE.ghp)).toEqual(['github-token']);
      expect(findSecrets(FAKE.ghp)).toEqual(['github-token']);
    });
  });

  describe('containsSecret', () => {
    test('should be true when any rule matches', () => {
      expect(containsSecret(`token ${FAKE.slack}`)).toBe(true);
    });

    test('should be false for ordinary text', () => {
      expect(containsSecret('The proxy blocks GitHub GraphQL.')).toBe(false);
    });
  });

  describe('SECRET_RULE_NAMES', () => {
    test('should name every rule findSecrets can report, uniquely', () => {
      expect(new Set(SECRET_RULE_NAMES).size).toBe(SECRET_RULE_NAMES.length);
      expect(SECRET_RULE_NAMES).toEqual([
        'private-key',
        'bearer-token',
        'basic-auth',
        'url-credentials',
        'secret-assignment',
        'aws-access-key',
        'github-token',
        'github-pat',
        'api-key',
        'stripe-key',
        'google-api-key',
        'gitlab-token',
        'npm-token',
        'huggingface-token',
        'slack-token',
        'slack-webhook',
        'jwt',
      ]);
    });
  });

  describe('isSecretKey', () => {
    test.each([
      'DEEPSEEK_API_KEY',
      'Password',
      'gh_token',
      'apikey',
      'AWS_ACCESS_KEY',
    ])('should treat %s as a secret key', (key) => {
      expect(isSecretKey(key)).toBe(true);
    });

    test.each(['file_path', 'command', 'cwd', 'max_tokens', 'total_tokens'])(
      'should not treat %s as a secret key',
      (key) => {
        expect(isSecretKey(key)).toBe(false);
      }
    );

    test('should not flag LLM token-count fields like max_tokens: 4096 as secrets', () => {
      const text = 'Use max_tokens: 4096 and input_tokens=1024 for summaries.';
      expect(findSecrets(text)).toEqual([]);
      expect(redactSecrets(text)).toBe(text);
    });

    test('should still flag secret keys like TOKEN_PERSONAL, INPUT_TOKEN, non-numeric max_tokens, and hyphen-terminated Google/GitLab tokens', () => {
      expect(isSecretKey('TOKEN_PERSONAL')).toBe(true);
      expect(isSecretKey('INPUT_TOKEN')).toBe(true);
      expect(isSecretKey('CACHE_TOKEN')).toBe(true);
      expect(isSecretKey('CONTEXT_TOKEN')).toBe(true);
      expect(findSecrets('TOKEN_PERSONAL=secretvalue123')).toEqual([
        'secret-assignment',
      ]);
      expect(findSecrets('INPUT_TOKEN=Zx9kOpaqueValue')).toEqual([
        'secret-assignment',
      ]);
      expect(findSecrets('max_tokens: opaqueSecretVal')).toEqual([
        'secret-assignment',
      ]);
      const googleHyphen = 'AI' + 'za' + 'a'.repeat(34) + '-';
      const gitlabHyphen = 'gl' + 'pat-' + 'a'.repeat(19) + '-';
      expect(findSecrets(`key ${googleHyphen} end`)).toEqual([
        'google-api-key',
      ]);
      expect(redactSecrets(`key ${googleHyphen} end`)).toBe(
        `key ${REDACTED} end`
      );
      expect(findSecrets(`pat ${gitlabHyphen} end`)).toEqual(['gitlab-token']);
      expect(redactSecrets(`pat ${gitlabHyphen} end`)).toBe(
        `pat ${REDACTED} end`
      );
    });
  });
});
