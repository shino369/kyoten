import {
  commandMatch,
  guardDecision,
  pathMatches,
  readPermissions,
} from '../permissions.js';

const PERMS = readPermissions({
  permissions: {
    deny: ['Read(./.env)', 'Read(~/.ssh/**)', 'Edit(./secrets/**)'],
  },
});
const where = { projectDir: '/proj', home: '/home/me' };

describe('commandMatch bypasses and over-blocking', () => {
  const prefixes = [
    ['rm'],
    ['npm'],
    ['sudo'],
    ['git', 'reset', '--hard'],
    ['git', 'push'],
  ];
  /** @param {string} line */
  const match = (line) => commandMatch(line, prefixes)?.join(' ') ?? null;

  test('should not deny words inside quotes', () => {
    expect(match('git commit -m "fix; rm thing"')).toBeNull();
    expect(match('echo "a && npm b"')).toBeNull();
    expect(match("echo 'a | rm x' && ls")).toBeNull();
    expect(match('echo "a \\" ; rm x"')).toBeNull();
    expect(match('echo unclosed "rm x')).toBeNull();
    expect(match("echo 'unclosed rm x")).toBeNull();
  });

  test('should still find a command after quoted arguments', () => {
    expect(match('echo "a b" && rm x')).toBe('rm');
    expect(match('"rm" x')).toBe('rm');
    expect(match('r\\m x')).toBe('rm');
    expect(match('\\rm x')).toBe('rm');
    expect(match('echo a \\\n rm x; rm y')).toBe('rm');
    expect(match('echo a\\')).toBeNull();
  });

  test('should split on &, subshells, braces, and substitutions', () => {
    expect(match('sleep 1 & rm x')).toBe('rm');
    expect(match('echo $(rm x)')).toBe('rm');
    expect(match('echo `rm x`')).toBe('rm');
    expect(match('(rm x)')).toBe('rm');
    expect(match('{ rm x; }')).toBe('rm');
    expect(match('X=$(rm x)')).toBe('rm');
    expect(match('echo "$(rm x)"')).toBe('rm');
    expect(match('echo "`npm i`"')).toBe('npm');
  });

  test('should skip leading shell words and wrappers', () => {
    for (const lead of [
      'if true; then',
      'for i in 1; do',
      'else',
      'elif x; then',
      '!',
      'env',
      'env -i FOO=1',
      'command',
      'exec',
      'nohup',
      'time -p',
      'xargs -n1',
    ]) {
      expect(match(`${lead} rm x`)).toBe('rm');
    }
  });

  test('should match sudo as a command and as a wrapper', () => {
    expect(match('sudo rm x')).toBe('sudo');
    expect(commandMatch('sudo rm x', [['rm']])).toEqual(['rm']);
    expect(commandMatch('sudo -E rm x', [['rm']])).toEqual(['rm']);
    expect(match('sudo')).toBe('sudo');
  });

  test('should match the command word by its basename', () => {
    expect(match('/bin/rm x')).toBe('rm');
    expect(match("'C:\\tools\\rm' x")).toBe('rm');
    expect(match('/')).toBeNull();
  });

  test('should skip git global options', () => {
    expect(match('git -C . reset --hard')).toBe('git reset --hard');
    expect(match('git -c core.x=1 push')).toBe('git push');
    expect(match('git --git-dir=.git --work-tree=. push')).toBe('git push');
    expect(match('git --git-dir .git --work-tree . push')).toBe('git push');
    expect(match('git --no-pager -ccore.x=1 push')).toBe('git push');
    expect(match('git -C')).toBeNull();
    expect(match('git status')).toBeNull();
  });

  test('should not treat command -v as running the command', () => {
    expect(match('command -v rm')).toBeNull();
  });

  test('should look inside sh -c with a quoted script', () => {
    expect(match(`bash -c "echo hi; rm x"`)).toBe('rm');
    expect(match('bash -c')).toBeNull();
  });
});

describe('pathMatches platform', () => {
  test('should compare case-insensitively on macOS and Windows only', () => {
    for (const platform of ['darwin', 'win32']) {
      expect(pathMatches('/proj/.ENV', './.env', { ...where, platform })).toBe(
        true
      );
    }
    expect(
      pathMatches('/proj/.ENV', './.env', { ...where, platform: 'linux' })
    ).toBe(false);
  });
});

describe('guardDecision paths and symlinks', () => {
  /**
   * @param {Record<string, unknown>} input
   * @param {Record<string, unknown>} [extra]
   */
  const decide = (input, extra = {}) =>
    guardDecision({ cwd: '/proj', ...input }, PERMS, {
      harness: 'dsh',
      ...where,
      platform: 'linux',
      ...extra,
    });
  /** @param {string} file_path */
  const read = (file_path) => ({
    tool_name: 'read',
    tool_input: { file_path },
  });
  /** @param {string} command */
  const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

  const windowsCodex = { harness: 'codex', platform: 'win32' };

  test('should resolve parent segments before checking Windows reads', () => {
    const options = {
      ...windowsCodex,
      realpath: (/** @type {string} */ file) =>
        file === '/proj/link' ? '/proj/secrets/item.txt' : file,
    };
    const fromSubdir = (/** @type {string} */ line) =>
      decide({ cwd: '/proj/utils', ...bash(line) }, options);
    expect(
      fromSubdir('Get-Content ../AGENTS.md,../docs/harness.md')
    ).toBeNull();
    expect(fromSubdir('Get-Content ./a,../link')?.decision).toBe('deny');
  });

  const shellRules = readPermissions({
    permissions: {
      deny: [
        'Bash(pwsh *)',
        'Bash(powershell *)',
        'Bash(npm *)',
        'Bash(cmd *)',
        'Bash(Invoke-WebRequest *)',
        'Bash(git push --force:*)',
      ],
      ask: [
        'Bash(git merge:*)',
        'Bash(git rebase:*)',
        'Bash(pnpm plugin add:*)',
      ],
    },
  });
  const windowsShell = (/** @type {string} */ command) =>
    guardDecision(bash(command), shellRules, {
      ...where,
      harness: 'codex',
      platform: 'win32',
    });

  test.each([
    'Get-Content AGENTS.md, README.md',
    "Get-Content -Path 'a b.md',資料\\c.md,d.md -Raw",
    'Get-Content -Raw a.md,b.md | Select-Object -First 1',
    'Get-Content -Path one,two -Encoding utf8',
    '(Get-Content config.json -Raw | ConvertFrom-Json).name',
    'Get-ChildItem | Where-Object { $_.Name -eq "pwsh" }',
    'Get-ChildItem | Select-Object Name,Length',
    'git diff -- README.md',
    'git log -1 --oneline -- README.md',
    'pnpm task help --e2e required',
    "Write-Output 'pwsh; npm i'",
    'Get-Content a,b # pwsh -Version',
    '# npm\nGet-Content readme.md',
    'Write-Output "a`"quote"',
    'Get-Content a` b.md,readme.md',
    "Select-String -Pattern 'secret.key' -Path README.md",
    "Select-String 'token.' README.md",
    "Select-String -Path README.md 'kyoten.'",
    "Select-String -Path README.md,AGENTS.md 'kyoten.'",
    'Get-Content -Delimiter abc. README.md',
    "git merge 'topic'",
    'git merge topic',
    'git rebase HEAD~2',
    'git merge -m "merge feature"',
    'git merge --strategy=ort topic',
    'pnpm plugin add --url https://example.invalid/test.git',
    'Select-String -Pattern test -Exclude "*.key" -Path README.md',
    "Get-Content README.md -Exclude '.env*'",
    "Select-String -Encoding utf8 'foo.' README.md",
    "Select-String -Encoding:utf8 'foo.' README.md",
    "Select-String -Context:1,2 'foo.' README.md",
    'Get-Content -TotalCount (1) README.md',
    'Get-Content -TotalCount:(1) README.md',
    'Get-Content -LiteralPath:("README.md")',
    "Select-String -Context:(1) 'word.' README.md",
    "Get-Content @(('one'), 'two')",
    "${result} = 'pwsh'",
    "Get-Content -Exclude:'.env*' README.md",
    "$map['key'] = 'pwsh'",
    '$結果 = "pwsh"',
    "Select-String -Context 2 'foo.' README.md",
    "Select-String -Context 1,2 'foo.' README.md",
    'Get-Content FileSystem::README.md',
    'Write-Output "$(Write-Output "pwsh")"',
    "Write-Output @('a'\n'pwsh')",
    'Write-Output "$(Write-Output ")" )"',
    "Write-Output '$(pwsh -Version)'",
    'Write-Output "$(Write-Output "#") # a comment\n Get-Date)"',
    'Write-Output "$(Write-Output "a""b")"',
    'Get-Content "README.md"',
    'Get-Content "$(\'README.md\')"',
    "return 'pwsh'",
    'Write-Output "$( (Get-Date); Write-Output "ok" )"',
    "& ('Get-Content') README.md",
    'rtk proxy git merge topic',
    'rtk -v proxy git merge topic',
    'rtk -v git merge topic',
    'Get-Content -LiteralPath @("one","two")',
    'Get-Content a,\n b',
    'Set-Location sub; Get-Content ok.txt',
    'Set-Location $dir; Get-Content C:\\work\\ok.txt',
    'Get-Content -Path:README.md',
    'Get-Item a,b; Get-Date # trailing comment',
    'Get-Content a,b; <# unfinished',
    "$shellName = 'pwsh'",
    '$names = @("pwsh","powershell")',
    "$state.Result='pwsh'",
    '$result = "PowerShell.exe"',
    'Get-Content -LiteralPath @(\r\n "hello",\r\n "world"\r\n)',
    'Get-Content a,b; <# description #> Get-Date',
    'pnpm plugin add --dir ./plugin',
    "@{ npm = '10'; pwsh = '7' }",
    "Select-Object @{ Name = 'npm'; Expression = { $_.Name } }",
    "@'\nDon't run this:\nnpm install\n'@ | Set-Content docs/guide.md",
    '@"\n`$(pwsh -Version)\n"@',
    'Get-Content (Join-Path docs harness.md)',
    'Get-Content (Get-Item README.md)',
    "Get-Content -LiteralPath @($file, 'README.md')",
    'Get-Content (Get-Item -LiteralPath "notes file.md")',
    'Get-Content (Join-Path -Path docs -ChildPath harness.md)',
    'Get-Content (Join-Path $base (Get-Date -Format yyyy))',
    'Get-Content (Join-Path docs harness.md -Resolve)',
    'Get-Content (Join-Path -Path docs -ChildPath harness.md -Verbose -Debug:$false)',
    'Get-Content (Join-Path docs harness.md -WarningVariable output.key)',
    "Get-Content @([string] 'plain', 'README.md')",
    'Get-Content (Get-Item -ErrorAction Stop -LiteralPath README.md)',
    "Write-Output @($file, 'pwsh')",
    'Get-Content (Get-Date), README.md',
    "Get-Content -LiteralPath:@'\nREADME.md\n'@",
    "Write-Output -InputObject:@'\nDon't run this:\nnpm test\n'@",
    "Select-String -Pattern:@'\nword.\n'@ -Path README.md",
    "@{ Found = 'tool=cmd' | Select-String -Pattern tool=cmd }",
    "@{ Found = 'tool=cmd' |\n Select-String -Pattern tool=cmd }",
    '@{ Found =\n Select-String -Pattern tool=cmd -Path README.md }',
    '@{ Found =\n # comment\n Select-String -Pattern tool=cmd -Path README.md }',
    "@{ A = { Get-Date }\n cmd = 'data' }",
    "@{ A = @{ b = 'c' }\n cmd = 'data' }",
    "@{ A = (Get-Date)\n cmd = 'data' }",
    "@{ A = 'first'; cmd = 'data' }",
    "Write-Output -InputObject:@'\n$(pwsh -Version)\n'@",
  ])('should preserve the original input and native policy for %s', (line) => {
    expect(windowsShell(line)).toBeNull();
  });

  test('should explain when even a single request cannot reach a native prompt', () => {
    expect(
      windowsShell('pnpm plugin add --url git@github.com:org/repo.git')
    ).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('simpler'),
    });
  });

  test.each([
    'pwsh -Version',
    'POWERSHELL.EXE -Version',
    'C:\\tools\\pwsh.exe -Version',
    "& 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' -Version",
    'Get-Content a,b; pwsh -Version',
    'Get-Item a,b | ForEach-Object { powershell -Version }',
    'rtk proxy pwsh -Version',
    'rtk -v proxy npm test',
    'Get-Content a,b; Invoke-WebRequest example.invalid',
    'Get-Content a,b; git -C ./demo push --force',
    'Get-Item a,b; git merge topic',
    'pnpm plugin add --dir a,b',
    'rtk run "Get-Item a,b"',
    'Write-Output "$(pwsh -Version)"',
    'Write-Output "$(pwsh -Command "Get-Date")"',
    'Write-Output "$( (Get-Date); pwsh -Version )"',
    'Write-Output "$( (Get-Date); git merge "topic" )"',
    'Write-Output "$(Get-Content ".env")"',
    'Write-Output "$(Write-Output "$(pwsh -Version)")"',
    'Write-Output "$(Write-Output ")"; pwsh -Version)"',
    "Write-Output @('a'\npwsh -Version)",
    "Write-Output @('a',\n'b'\nGet-Content .env)",
    "& ('pwsh') -Version",
    "& ('C:\\Program Files\\PowerShell\\7\\pwsh.exe') -Version",
    "& ('git') push --force",
    '& $("pwsh") -Version',
    '& @("pwsh") -Version',
    'Write-Output "$(Get-Date; <# comment #> pwsh -Version)"',
    'Write-Output "$(Get-Date; git merge "two words")"',
    'Get-Content "$(\'.env\')"',
    'Get-Content UnknownProvider::example',
    '& ($commandName) -Version',
    '& (("pwsh")) -Version',
    '& "$(\'pwsh\')" -Version',
    '[string[]]$list = pwsh -Version',
    '('.repeat(70) + 'Get-Date' + ')'.repeat(70),
    '[string]$x = pwsh -Version',
    "$map = @{}; $map['key'] = pwsh -Version",
    '$結果 = pwsh -Version',
    '${result} = pwsh -Version',
    '${result} = git merge topic',
    '$a, $b = pwsh -Version',
    '$arr[0] = pwsh -Version',
    'git merge --strategy=ort topic; Get-Item a,b',
    'git merge -m "$(Get-Date)" topic',
    'Get-Item a,b # comment\nreturn pwsh -Version',
    '$result = powershell -Version',
    '$result=pwsh -Version',
    '$result += pwsh -Version',
    '$result+=pwsh -Version',
    '$result += git merge topic',
    'Get-Content a,b; <# description #> pwsh -Version',
    'Get-Content a,b; <# description #> git merge topic',
    'apply_patch --help; pwsh -Version',
    'rtk -v proxy git merge topic; Get-Item a,b',
    'apply_patch --help; Get-Content -LiteralPath a, .env.test',
    'Set-Location $dir; Get-Content file.txt',
    'cd one; cd two; Get-Content link.txt',
    'Get-Content -LiteralPath:docs/.env.test',
    'Get-Item a,b; . powershell -Version',
    'Get-Item a,b; `\npwsh -Version',
    '@{ a = pwsh -Version }',
    "@{ 'a' = pwsh -Version }",
    '@{ a = npm test }',
    '@{ a = git merge topic }',
    "@{ value = & 'git' merge --strategy=ort topic }",
    '@{ value = Write-Output ok | git merge --strategy=ort topic }',
    '@{ value =\n git merge --strategy=ort topic }',
    "@{ outer = @{ value = & 'git' merge --strategy=ort topic } }",
    'Write-Output $(pwsh ,$args)',
    "@{ value = & 'git' merge --strategy=ort topic; cmd = 'data' }",
    '@{ value =\n Select-String -Pattern tool=other -Path .env }',
    'Write-Output -InputObject:@"\none " quote\n\'$(pwsh -Version)\'\n"@',
    '@{ a = Get-Content .env }',
    '[pscustomobject]@{ a = pwsh -Version }',
    '@{ a = { pwsh -Version }; b = 1 }',
    "@{ a = { Write-Output 'ok' }; b = pwsh -Version }",
    '@{ a = @{ b = pwsh -Version } }',
    '@{ a = 1\n b = pwsh -Version }',
    "@'\npwsh\n'@ | Out-Null; & @'\npwsh\n'@ -Version",
    "Get-Content @'\n.env\n'@",
    '@"\none "quote\n\'$(pwsh -Version)\'\n"@',
    '@"\none "quote\n\'$(Get-Content .env)\'\n"@',
    'Get-Content FileSystem::',
  ])('should block restricted or hidden approval commands: %s', (line) => {
    expect(windowsShell(line)?.decision).toBe('deny');
  });
  test.each([
    'docs/.env.local',
    '.envrc',
    'docs\\Secrets\\file.txt',
    'sub/credentials.json',
    'sub/example.KEY',
    'sub/example.pem',
    '.aws/config',
    '.ssh/config',
  ])('should deny protected names in a list with %s', (file) => {
    expect(decide(bash('Get-Content a, ' + file), windowsCodex)?.decision).toBe(
      'deny'
    );
  });

  test('should check all read targets including symlinks', () => {
    const options = {
      ...windowsCodex,
      realpath: (/** @type {string} */ file) =>
        file === '/proj/link' ? '/elsewhere/sub/.env.local' : file,
    };
    for (const command of ['Get-Content .ENV, a', 'Get-Content a, link']) {
      expect(decide(bash(command), options)).toMatchObject({
        decision: 'deny',
      });
    }
  });

  test.each([
    'Get-Content -LiteralPath a,\n link',
    "$map['key'] = Get-Content link",
    '$結果 = Get-Content link',
    "Get-Content -Path @('plain'; ('link'))",
    "Get-Content -LiteralPath @(('one'), 'link')",
    "Get-Content -LiteralPath @(('one'), ('two'), 'link')",
    "Get-Content -LiteralPath:('link')",
    'Get-Content -TotalCount:(1) link',
    'Write-Output hi\rGet-Content link',
    '${result} = Get-Content link',
    'Get-Content -TotalCount (1) link',
    "Write-Output ',' # separator\nGet-Content link",
    'Select-String -Pattern:word link',
    'Get-Content FileSystem::link',
    'Get-Content Microsoft.PowerShell.Core\\FileSystem::link',
    'Get-Content -LiteralPath @(\n "one",\n "link"\n)',
    'Get-Content -LiteralPath one, # note\r\n link',
    'Get-Content -LiteralPath `\r\nlink',
    '$state.Result=Get-Content link',
    '$files +=Get-Content link',
    'Set-Location ~; Get-Content item',
    'Set-Location -Path:sub; Get-Content nested',
    'Set-Location -LiteralPath:sub; Get-Content nested',
    "Get-Content '-Raw'",
    'Get-Content "-Path"',
    'Get-Content -LiteralPath @("a","link")',
    "Get-Content ('a','link')",
    'Get-Content -LiteralPath a,"-link"',
    "Get-Content -LiteralPath a,'O''Brien'",
    "Get-Content -LiteralPath:@'\nlink\n'@",
    'Get-Content -Path:@"\r\nlink\r\n"@',
    '@{ Found =\n Select-String -Pattern tool=other -Path link }',
    "$p = 'plain'; Get-Content -LiteralPath @($p, 'link')",
    "Get-Content @($p, 'first', 'link')",
    "Get-Content @($p, ('link'))",
    "Get-Content @([string] 'plain', 'link')",
    "Get-Content @([string] 'link', 'plain')",
    "Get-Content -LiteralPath @([string] $p, 'link')",
    'Get-Content (Get-Item link)',
    'Get-Content (Get-Item -LiteralPath link)',
    'Get-Content (Get-Item -Path:link)',
    'Get-Content (Get-Item -LiteralPath plain,link)',
    'Get-Content (Join-Path . link)',
    'Get-Content (Join-Path sub nested)',
    'Get-Content (Join-Path -Path sub -ChildPath nested)',
    'Get-Content (Join-Path -ChildPath nested -Path sub)',
    'Get-Content (Join-Path -Path:sub -ChildPath:nested)',
    'Get-Content (Get-Item (Join-Path sub nested))',
    'Get-Content (Join-Path . sub nested)',
    'Get-Content (Join-Path .,sub nested)',
    'Get-Content (Join-Path -Path . -ChildPath sub -AdditionalChildPath nested)',
    'Get-Content (Join-Path -Path . -AdditionalChildPath nested -ChildPath sub)',
    'Get-Content (Join-Path -AdditionalChildPath:nested -ChildPath:sub -Path:.)',
    'Get-Content (Join-Path -ChildPath sub . nested)',
    'Get-Content (Join-Path sub nested -Verbose)',
    'Get-Content (Join-Path -Verbose -Path sub -ChildPath nested -Debug:$false)',
    'Get-Content (Join-Path sub nested -ErrorAction Stop -WarningAction Continue)',
    'Get-Content (Join-Path -PSPath sub -ChildPath nested -Resolve)',
    'Get-Content (Join-Path -Path . -ChildPath sub,nested -vb)',
    'Get-Content (Join-Path -Path .,sub -ChildPath nested -EA:Stop)',
    "Get-Content (Join-Path sub 'nested' -OutVariable test)",
    'Get-Content (Join-Path . (Join-Path sub nested))',
    'Get-Content (gi -LiteralPath link)',
    'Get-Content (Get-Item -Force -Path link -ErrorAction Stop)',
    'Get-Content "$(Join-Path sub nested)"',
    'Get-Content @((Get-Date), "link")',
    'Get-Content (Join-Path sub nested),plain',
    'Set-Location sub; Get-Content nested',
    'cd -LiteralPath sub; Get-Content nested',
    'Select-String -Path a,link "word."',
    'apply_patch --help; Get-Content a,link',
  ])('should resolve static read targets in %s', (line) => {
    const links = new Set([
      '/home/me/item',
      '/proj/-Raw',
      '/proj/-Path',
      '/proj/link',
      '/proj/-link',
      "/proj/O'Brien",
      '/proj/sub/nested',
    ]);
    const realpath = (/** @type {string} */ file) =>
      links.has(file) ? '/proj/.env' : file;
    expect(decide(bash(line), { ...windowsCodex, realpath })?.decision).toBe(
      'deny'
    );
  });

  test.each([
    'Get-Content -Raw a,docs/.env.local',
    'Get-Content C:.env',
    'Get-Content C:secrets\\test.txt',
    'Get-Content FileSystem::.env',
    'Get-Content Microsoft.PowerShell.Core\\FileSystem::.env',
    'Get-Content a.md, .env.d/example.txt',
    'Get-Content a.md, .env/example.txt',
    'Get-Content -LiteralPath a, "docs/.env.local" | Select-Object -First 1',
    'Get-Content (Get-Date), .env',
    'Get-Content a, b.key.',
    "Get-Content a, 'b.key '",
    "Get-Content a, 'secrets /b.md'",
    'Get-Content a, secrets./b.md',
    'Get-Content a, .../b.md',
    'Get-Content -Path protected.key -Encoding utf8',
    'Select-String -Pattern test -Path a,secrets/hidden',
    'cat a,sub/.env.local',
  ])('should block protected or ambiguous Windows reads: %s', (line) => {
    expect(decide(bash(line), windowsCodex)?.decision).toBe('deny');
  });

  test('should leave other harnesses and platforms unchanged and accept a benign argv', () => {
    const input = bash('Get-Content a,b');
    expect(decide(input, { harness: 'codex' })).toBeNull();
    expect(decide(input, { platform: 'win32' })).toBeNull();
    expect(decide(input, { harness: 'agy', platform: 'win32' })).toBeNull();
    expect(
      decide(
        { tool_name: 'Bash', tool_input: { command: ['Get-Content', 'a,b'] } },
        windowsCodex
      )
    ).toBeNull();
  });

  test('should ignore case on macOS and Windows', () => {
    expect(decide(read('/proj/.ENV'), { platform: 'darwin' })).not.toBeNull();
    expect(decide(read('/proj/.ENV'), { platform: 'win32' })).not.toBeNull();
    expect(decide(read('/proj/.ENV'))).toBeNull();
  });

  test('should expand a leading ~/ to the home dir', () => {
    expect(decide(read('~/.ssh/id_rsa'))).toMatchObject({ decision: 'deny' });
    expect(decide(read('~/ok'))).toBeNull();
  });

  test('should check the resolved path of a symlink', () => {
    const realpath = (/** @type {string} */ file) =>
      file === '/proj/link' ? '/proj/.env' : file;
    expect(decide(read('link'), { realpath })).toMatchObject({
      decision: 'deny',
    });
    expect(decide(read('other'), { realpath })).toBeNull();
  });

  test('should match against a resolved project dir (macOS /var -> /private/var)', () => {
    const realpath = (/** @type {string} */ file) =>
      file.replace(/^\/proj/, '/private/proj');
    expect(decide(read('/proj/.env'), { realpath })).not.toBeNull();
    expect(decide(read('/private/proj/.env'), { realpath })).not.toBeNull();
  });

  test('should resolve patch paths against the cd directory', () => {
    const codex = { harness: 'codex' };
    expect(
      decide(
        bash("cd secrets && apply_patch <<'EOF'\n*** Update File: x.txt\nEOF"),
        codex
      )
    ).toMatchObject({ decision: 'deny' });
    expect(
      decide(
        bash(
          "cd ../elsewhere && apply_patch <<'EOF'\n*** Update File: secrets/x.txt\nEOF"
        ),
        codex
      )
    ).toBeNull();
    expect(
      decide(
        bash("cd ~ && apply_patch <<'EOF'\n*** Update File: secrets/x\nEOF"),
        codex
      )
    ).toBeNull();
  });
});
