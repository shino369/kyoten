# Kyoten

![Kyoten · 夕暮れの駅で仲間を先導するエーちゃん](./docs/images/kyoten-platform.webp)

> **AI コーディングエージェントのための個人用ホームベース** — プログラミング、ドキュメント作成、リサーチ、翻訳、生成 AI 作業を 1 つの共有ワークスペースに集約します。✨

[![Test CI](https://github.com/shino369/kyoten/actions/workflows/test.yml/badge.svg)](https://github.com/shino369/kyoten/actions/workflows/test.yml)
[![Code · ISC](https://img.shields.io/badge/Code-ISC-blue.svg)](./LICENSE)

🌐 [English](./README.md) · **日本語** · [繁體中文](./README.zh-TW.md)

---

**Kyoten（拠点）** は、AI エージェント関連の設定をすべて 1 つのクリーンでポータブルなリポジトリにまとめるワークスペースです。ツールごとにルール、フック、スキル、メモリを重複設定する必要はありません。この拠点を一度セットアップするだけで、**Claude Code**、**Codex**、**Antigravity CLI (`agy`)**、**DeepSeek Harness (`dsh`)** をシームレスに使い分けられます。

すべてプレーンな Node.js ESM で動作し、ランタイム依存ゼロ・ビルドステップ不要のシンプルな構成です。kyoten ランチャーを使うことも、リポジトリをクローンして直接作業することもできます。

## ✨ なぜ Kyoten なのか？

- **🤝 1 つの拠点、4 つのハーネス** — 正規の指示書 (`AGENTS.md`)、共通フック (`utils/harness/hooks.js`)、同期されたロールプロンプトを Claude Code、Codex、Antigravity CLI (`agy`)、DeepSeek Harness (`dsh`) 間で共有し、`pnpm harness sync` で常に同期します。
- **📝 タスクの継続性とクリーンコンテキスト・レビュー (`pnpm task`)** — セッションごとのアクティブタスク管理 (`plan.md`, `state.json`, `NOTES.md`)、ステップ間の依存関係、検証ゲート、独立した 2 ラウンドのレビュー＋トリアージループを備えています。
- **🧠 個人メモリ・パーソナライゼーション・E2EE 同期 (`pnpm memory`, `pnpm sync`)** — git 管理外のローカルメモリ機能です。コアブロック注入、プロンプト／失敗時の想起、マルチエージェントによるバックグラウンド抽出・統合、エージェントの口調カスタマイズ (`pnpm memory personalize`)、およびオプトインのマシン間 E2EE Git Vault 同期 (`docs/sync.md`) に対応しています。
- **🚀 マルチエージェント・オーケストレーション (`pnpm agent`, `pnpm loop`, `pnpm swarm`)** — 別のエージェントにヘッドレスでセカンドオピニオンを求めたり、git worktree 内で無人実行の修正・レビューループを回したり、実行可能なステップをクリーンなコンテキストで複数 worktree に並列展開したりできます。
- **🧩 モジュラーなスキルエコシステム (`skills-lock.json`)** — リポジトリ管理下のワークスペーススキルに加え、ロックファイルで固定された外部スキル（[`shino369/kyoten-skills`](https://github.com/shino369/kyoten-skills) のポータブルスキルを含む）を `pnpm plugin` で管理します。自作のサブエージェントやフックもアップデート後まで保持されます。
- **🛡️ 組み込みガードレールと品質ゲート (`pnpm check`)** — シークレット保護、取り消し可能な削除 (`pnpm task rm`)、サプライチェーン強化、全ハーネス共通の git フック、TypeScript の型チェック、ESLint、Prettier、カバレッジの下限を 95% に設定した Vitest を統合しています。

> 📖 すべてのコマンドとフラグを確認したい場合は、自動生成された [CLI リファレンス](docs/cli.md) およびアーキテクチャ全体を解説した [docs/harness.md](docs/harness.md) をご覧ください。

## 📋 動作要件

- **Node.js 24 以降**（`.nvmrc` で 24 を指定。`agent-browser` は 24 以上が必須です）
- **pnpm 12.14.0**（Corepack 経由で `package.json` に固定）— `corepack enable` を実行するか、コマンドの先頭に `corepack pnpm` を付けて実行してください
- **Chrome / Chromium** _（任意）_ — Playwright の E2E テストおよびブラウザ操作スキルで使用します
- **`uv`** _（任意。バージョン固定されたクリエイティブスキルでは `>= 0.9.17`）_ — `browser-use` ランタイムおよび Python 3.12 のスキルスクリプト（`skill-creator`、およびオプトインのクリエイティブスキル `transparent-background` / `game-image-extraction` / `psd-flats-cleanup` / `live2d-from-image`）で使用します
- **`gh` CLI** _（任意）_ — GitHub ワークフローおよび PR レビューで使用します

## 🚀 はじめに

Node.js・Git・pnpm が揃っていれば、管理ホームを初期化してすぐにエージェントを起動できます。

```bash
npx kyoten init
npx kyoten            # Claude Code (default), or: codex | dsh | dscc | agy
```

クローンしたリポジトリから直接作業する場合は、リポジトリ内でセットアップを実行してください。

```bash
git clone https://github.com/shino369/kyoten.git
cd kyoten
corepack enable
pnpm workspace:setup   # install deps + pinned skills, link skills, enable git hooks, init memory
pnpm workspace:check   # verify setup; every failure prints a Fix command
```

オプションのセットアップフラグ：

- `--with-browsers` — `agent-browser` と Playwright の Chromium をインストールします
- `--skip-skills` — オフライン時に外部スキルのダウンロードをスキップします
- `--target <dir>` — 別のハーネスのスキルフォルダにスキルをリンクします

トラブルシューティングについては `.agents/skills/workspace-setup/SKILL.md` を参照してください。

品質ゲート全体（型チェック、リント、フォーマットチェック、カバレッジを計測するテスト）を実行します。

```bash
pnpm check
```

このディレクトリ内でエージェントを起動するか、`pnpm kyoten [<agent>]` を使ってクローンから起動してください。

## kyoten ランチャー

`kyoten` は、**ホーム**（kyoten ワークスペース：`~/.kyoten`、または登録済みのクローン）の中でエージェントを起動します。そのため、どのフォルダから起動しても、クローン内とまったく同じようにフック、タスク、メモリ、スキル、ロールが動作します。エージェント名の後ろに渡した引数はそのままエージェントへ渡され、`kyoten` が権限バイパスフラグを勝手に追加することはありません。完全なガイド：[docs/kyoten.md](docs/kyoten.md)。

| コマンド                                         | 内容                                                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `kyoten [claude\|codex\|dsh\|dscc\|agy] [args…]` | ホーム内でエージェントを起動（デフォルトは `claude`。`kyoten -c` は `claude -c`）                                  |
| `kyoten init [<dir>] [--memory on\|off]`         | ホームを作成してセットアップ。`<dir>` を指定するとデフォルトホームに設定（既存のクローンはコピーせずそのまま登録） |
| `kyoten update`                                  | `kyoten` が作成したホームへ新しいスナップショットをマージ。自分のコミットは保持（クローンは `git pull` を使用）    |
| `kyoten doctor`                                  | 前提条件、エージェント、信頼設定、メモリ保存状態、DSH、dscc キーを確認し、最後に `pnpm workspace:check` を実行     |
| `kyoten run <script> [args…]`                    | どのフォルダからでもホーム内のワークスペーススクリプトを実行：`kyoten run task status`                             |
| `kyoten where` · `kyoten config …`               | ホームのパスと選択ルールを表示 · 設定を表示または変更（`home`, `args.<agent>`, `addDir`）                          |
| `kyoten reset [--all]`                           | `kyoten` が作成したホームを退避（削除ではなくリネーム。元に戻すコマンドを表示）                                    |
| `kyoten backup` · `kyoten restore <dir>`         | メモリ、タスク、設定、ローカルコミットをフォルダへバックアップ · バックアップを取り込み（上書きせずマージ）        |
| `kyoten dscc --set-key` · `--show`               | DeepSeek API キーをワークスペース外へ安全に保存 · キーをマスクした状態でプロファイルを表示                         |

- **ホーム外のプロジェクトでの作業**：別の git リポジトリ内で起動すると、`kyoten`、`kyoten codex`、`kyoten dscc`、`kyoten agy` は自動的に `--add-dir=<repository>` を付与します。これにより、フック・タスク・メモリはホーム側に保ったまま、そのリポジトリを編集できます（`--no-add-dir` または設定の `"addDir": false` で無効化可能。ユーザーホーム `~` 以上にあるリポジトリは自動付与されません）。複数ステップの作業には `pnpm task new … --repo <path>` を使用してください。
- **DSH**：Web UI で **Choose workspace** をクリックし、ホームを選択してください（パスは `kyoten dsh` が出力します）。別のワークスペースで開始されたセッションには、開始時にその旨が通知されます。
- **実行コスト**：フック、監査ログ、フォーマッターはローカルのみで動作します。Stop ループはコードタスクでテストを実行し、レビューラウンドは契約プラン上でサブエージェントを使用します。メモリ抽出（保存がオンのときのみ）はセッション終了ごとにバックグラウンドで 1 回呼び出されます。
- **更新で上書きしない設計**：`kyoten` が作成したホームは git リポジトリになっており、`kyoten/upstream` ブランチにスナップショット、`main` ブランチに自分のコミットを含む状態を保持します。`kyoten update` は通常の git マージとして取り込みます。

## 🗂️ リポジトリ構成

```text
.
├── .agents/
│   ├── agents/              # Generated Antigravity role prompts (pnpm harness sync)
│   ├── hooks.json           # Generated Antigravity hooks config
│   └── skills/              # Skills: project-owned (tracked) + external (git-ignored)
├── .claude/
│   ├── agents/              # Canonical role prompts / subagents
│   ├── hooks/               # Hook entry points (task brief, context monitor, audit, format)
│   ├── rules/               # Path-scoped rules (scripts, tests)
│   ├── skills/              # Links into .agents/skills (generated, git-ignored)
│   └── workflows/           # Saved Claude Code workflows (implement-plan)
├── .codex/                  # Generated Codex hooks, rules, and role prompts
├── .dsh/                    # Generated DSH hooks and workspace patch overlay
├── .githooks/               # pre-commit + commit-msg (all harnesses)
├── docs/
│   ├── cli.md               # Generated CLI reference (pnpm docs:cli)
│   ├── harness.md           # Full harness architecture & worked examples
│   ├── kyoten.md            # Launcher and managed-home guide
│   ├── sync.md              # Opt-in E2EE git-vault memory sync guide
│   └── testing/             # Deep testing & mocking guides
├── e2e/                     # Playwright e2e tests
├── tasks/                   # Machine-local task folders (git-ignored)
├── templates/task/          # plan / NOTES / REVIEW / STUDIES templates for pnpm task
├── tools/                   # catalog.json (tracked) + local.json (this machine, git-ignored)
├── utils/                   # Shared Node ESM utilities (task, memory, sync, harness, loop, swarm, agent, tools)
├── AGENTS.md                # Canonical instructions for every agent harness
├── CLAUDE.md                # @AGENTS.md + Claude-Code-only notes
├── skills-lock.json         # Pinned external skills lockfile (skills.sh)
└── ...
```

外部スキルは git にコミットされません。`pnpm plugin sync` を実行すると、`skills-lock.json` の推奨セットが `.agents/skills/`（git 管理外）にインストールされるため、自分のマシンに何を導入するかを手元で管理できます。

## 🤖 対応ハーネスとオーケストレーション

| ハーネス                     | 指示ファイル                                             | スキルと連携機能                                                                            |
| ---------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Claude Code**              | `CLAUDE.md` → `@AGENTS.md`                               | `.claude/skills/` リンク、`.claude/settings.json`、フック、サブエージェント                 |
| **Codex**                    | `AGENTS.md`                                              | `.agents/skills/`（ネイティブ対応）、`.codex/hooks.json`、`.codex/rules/`、`.codex/agents/` |
| **Antigravity CLI (`agy`)**  | `AGENTS.md`（24,000 バイト以下）                         | `.agents/skills/`（ネイティブ対応）、`.agents/hooks.json`（6 イベント）、`.agents/agents/`  |
| **DeepSeek Harness (`dsh`)** | `AGENTS.md`（`--patch .dsh/workspace.patch.yml` で起動） | `.agents/skills/`、`.dsh/hooks.json`、Claude フックブリッジ _（一部検証済み）_              |

正規のソースファイルから各ハーネス設定を再生成するには `pnpm harness sync` を、設定が一致しているか確認するには `pnpm harness check` を実行します。`.githooks/` 内の git フックはすべてのハーネスに対してフォーマット、リント、Conventional Commits を強制し、`pnpm task status` は `SessionStart` が注入するものと同じ再開ブリーフを出力します。

### 🛠️ ツール管理と他エージェントの呼び出し

`pnpm tools scan` はマシンにインストールされているエージェント、CLI、ランタイムを検出し、`tools/catalog.json` と照合して `tools/local.json`（git 管理外）に保存します。`SessionStart` には 1 行のツールサマリーが含まれるため、各エージェントはどのツールへ委譲できるかを把握できます。

```bash
pnpm tools list --all                                   # see installed tools and install hints
pnpm tools add dsh --kind agent --command "npx -y @deepseek-ai/dsh"
pnpm agent ask --agent codex "Review utils/task/loop.js for edge cases"   # read-only second opinion
pnpm loop my-task --agent codex --max 3                 # unattended fix-until-green in a worktree
pnpm loop my-task --agent codex --review --reviewer claude   # + independent review rounds & fixes
pnpm swarm my-task --agent claude --workers 2           # parallel workers, one worktree per step
```

ヘッドレスで起動されるすべての子プロセスは `MEMORY_EXTRACT=1` 付きで実行され（メモリフックを抑止し、セッションを抽出キューから除外します）、メモリをネイティブに読み込む仕組みもないため、レビューや修正は常にクリーンなコンテキストで開始されます。

## 📝 タスク管理とレビューループ

作業中に生成されるファイルは `tasks/<task-name-yymmdd>/` に保存され、`pnpm task` で管理します。これにより、どのエージェントでも（もちろんご自身でも）文脈を失わずに作業を中断、引き継ぎ、再開できます：

```bash
pnpm task new some-task --goal "Translate the X post" --step "Draft" --step "Proofread" --verify "pnpm check"
pnpm task step s1 start            # … work …
pnpm task step s1 done -m "draft in translated/"
pnpm task note --done "drafted" --next "proofread section 2"
pnpm task status                   # resume brief: goal, next step, last note, verify, git
```

```text
tasks/some-task-260101/
├── plan.md                        # goal, acceptance, generated steps, decisions
├── state.json                     # machine state (managed only via pnpm task)
├── NOTES.md                       # append-only progress log
├── reviews/REVIEW_some-task.md    # pnpm task template review
├── studies/STUDIES_some-task.md   # pnpm task template study
└── scripts/ docs/ translated/ tmp/
```

各セッションにはそれぞれ専用のアクティブタスクが紐づきます（新規セッションのデフォルトは `tasks/.active` です）。対応ハーネスでは `SessionStart` 時に再開ブリーフが自動注入され、コードタスクは **計画 → テストファースト実装 → クリーンコンテキスト・レビュー (`pnpm task review`) → 独立トリアージ → 修正**（最大 2 ラウンド）という体系化された品質ループに沿って進みます。詳細は `AGENTS.md` §4 および [docs/harness.md](docs/harness.md) を参照してください。`tasks/` と `logs/` は git 管理外のため、タスクは各マシン固有のプライベートな記録として保持されます。

## 🧠 ローカルの個人メモリ・パーソナライゼーション・E2EE 同期

セッションやハーネスをまたいで、継続的な好み、マシン固有の回避策、リポジトリに関する知見をエージェントが記憶します。データは git 管理外の `memory/` にローカル保存されます（`pnpm sync` にオプトインしない限り外部に送信されることはありません）。メモリフックが、すべてのハーネスのセッション開始時に、あなたの指示、ペルソナ 1 つ、メモリを注入します：

```bash
pnpm memory init                    # once (pnpm workspace:setup runs it)
pnpm memory                         # status: notes, core block, saving on/off, extraction queue
pnpm memory add "The user prefers design first, then review." --scope user --type preference --tags design,review
pnpm memory recall "how do I merge this PR"   # preview what the hooks would inject
pnpm memory personalize --presets   # set how agents talk to you (chat only, never code/commits)
pnpm memory personalize --language "Japanese"   # keep your reply language even when writing in English
pnpm memory personalize --guard ja              # send a reply that slipped out of Japanese back once (ja|zh|off)
pnpm memory personalize --persona-file persona.md   # load a longer markdown persona
# or edit memory/persona.md directly: pnpm memory init (and workspace:setup) apply your edits
pnpm memory personalize --off       # pause saved response personalization
pnpm memory personalize --on        # resume in new sessions
pnpm memory off --session           # incognito session (no saving)
pnpm memory export                  # checksummed .tar.gz backup; restore via import <file> --dry-run
```

- **マルチエージェントによるバックグラウンドジョブ**：メモリの抽出、週次の統合、ペルソナの圧縮・監査は、デフォルトで**そのセッション自身のエージェント CLI** (`claude`, `codex`, `dsh`, `agy`) で実行されます。`pnpm memory set --extract-agent <agent>` で任意の CLI を指定することも可能です。
- **ツール無効化の分離環境**：メモリジョブはツールを無効化した空の一時フォルダ内で実行されます。Codex は MCP サーバーが未設定であればそのまま動作します（Codex の MCP サーバーを設定している場合はフェイルクローズで安全に停止し、`--extract-agent` を切り替えるための `Fix:` コマンドを表示します）。また、Claude・Codex・Antigravity の分離フラグではダブルクォートを避けることで、Windows の `.cmd` シムでも問題なく動作するようにしています。
- **保存の一時停止**：`pnpm memory off` を実行すると、自動抽出と週次統合の両方が一時停止します（手動での `pnpm memory consolidate` は `--force` を指定しない限り拒否されますが、`--dry-run` は常に実行できます）。
- **管理ホーム**：新しく作成したホームでは、セットアップ時にオプトインしない限り自動保存はオフの状態で開始されます。あとから有効にするには `kyoten run memory on` を実行してください。
- **エージェント別ペルソナ**：`pnpm memory personalize --for <claude|codex|dsh|dscc|agy> --persona-file persona.md` で設定できます。ランチャーのフックがセッションごとに選択されたペルソナを適用します。
- **オプトイン E2EE 同期 (`pnpm sync`)**：デフォルトはオフです。ご自身のプライベート git リポジトリ経由で、`user` ノート、許可リストに登録した `repo` ノート、タスクダイジェスト（作成元マシン名付き）、ペルソナ、`memory/instructions.md` をマシン間でエンドツーエンド暗号化同期できます（Node.js 標準の `node:crypto` を使用：X25519 + HKDF-SHA256 + ChaCha20-Poly1305 + Ed25519 署名）。`full`・`receive`（MDM 管理端末では自動デフォルト）・`off` の各モード、`SessionStart` 自動 pull／`SessionEnd` 自動 push、`pnpm memory undo` 用スナップショットに対応し、`machine` ノートとシークレットは一切同期されません。詳細は [docs/sync.md](docs/sync.md) を参照してください。

メモリライフサイクルおよび同期の詳細は `AGENTS.md` §13、[docs/harness.md](docs/harness.md)、[docs/sync.md](docs/sync.md) を参照してください。

## 🧩 スキル

`pnpm plugin list --skill` を実行すると、組み込みのスキルと自分で追加したスキルの一覧や、それぞれの取得元を確認できます。kyoten ホームでは `pnpm plugin` の代わりに `kyoten plugin` を使ってください。

### 🏠 プロジェクト固有スキル

| スキル            | 概要                                                                           |
| ----------------- | ------------------------------------------------------------------------------ |
| `workspace-setup` | このワークスペースの初期化・修復（依存関係、スキル、リンク、フック、メモリ）。 |
| `context-manager` | コンテキストモニターと連携したコンテキスト劣化の防止・回復。                   |
| `web-browsing`    | Web 操作、実ブラウザセッション、E2E テストにおけるツール選定とワークフロー。   |

### 📦 外部スキル

`pnpm plugin sync` は、`skills-lock.json`（ワークスペースのデフォルト）と `skills-lock.local.json`（自分で追加したスキル）に記載されたスキルのうち、未インストールのものをインストールします。`agent-browser` スキルは pnpm の依存パッケージに含まれています。各スキルには提供元のプロジェクトのライセンスが適用されます。

#### ✨ Kyoten Skills ([shino369/kyoten-skills](https://github.com/shino369/kyoten-skills), MIT)

デフォルト収録 (`skills-lock.json`):

| スキル                  | カテゴリ       | 概要                                                                                                         |
| ----------------------- | -------------- | ------------------------------------------------------------------------------------------------------------ |
| `dependency-update`     | `dependencies` | `analyze_deps.mjs` を使った Dependabot 形式の pnpm 依存関係アップデート。                                    |
| `security-update`       | `dependencies` | リリース経過日数チェック付きの CVE・監査パッチ適用。                                                         |
| `translation-expertise` | `translation`  | EN ↔ JA ↔ zh-TW のハウススタイル、1:1 構造一致、台湾華語・日本語の用語トラップ対策。                         |
| `design-principles`     | `engineering`  | 設計とテストファーストのコーディング。データと境界を先に決め、状態の所有者は一つ、テストは振る舞いを検証。   |
| `code-review`           | `engineering`  | 仕様と規約の 2 軸レビュー（指摘ごとに失敗シナリオと修正案を付記）と、再現から始めるバグ診断。                |
| `grounded-research`     | `engineering`  | 一次情報に基づくリサーチ。単発の調査から並列サブエージェントまで対応し、出典付きの回答と未解決リストを作成。 |

`engineering` スキルは、[pstack](https://github.com/cursor/plugins/tree/main/pstack) (MIT, Lauren Tan)、[mattpocock/skills](https://github.com/mattpocock/skills) (MIT, Matt Pocock)、[google-gemini/demolab](https://github.com/google-gemini/demolab) の `deep-research` (Apache-2.0) のアイデアをもとに、kyoten 向けに書かれています。

以下のクリエイティブ系スキルは、必要に応じて `pnpm plugin add --url shino369/kyoten-skills --skill <name>` で個別にインストールできます。

| スキル                   | カテゴリ   | 概要                                                                                                                                                                                                                           |
| ------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `transparent-background` | `creative` | 単色背景画像をきれいなエッジの透過 PNG に変換（残存ピクセル除去・再着色にも対応）。                                                                                                                                            |
| `game-image-extraction`  | `creative` | Unity (`*_Data`/Addressables) および吉里吉里 2/Z (`.xp3`) ゲーム画像の抽出・変換・メタデータ検証。                                                                                                                             |
| `psd-flats-cleanup`      | `creative` | レイヤー付き 8-bit RGB PSD の下塗り（ベタ塗り）を線画に沿って整形し、編集可能な PSD コピーとレビュー PNG を出力。作：[staryume](https://github.com/staryume) ([Coloring Helper](https://github.com/staryume/ColoringHelper))。 |
| `japanese-tts`           | `creative` | `speech.cpp` または `irodori-cpu` で Drama-3-Japanese または Irodori-TTS（v5 または v4.1）を使い、日本語の音声やささやき声を生成。                                                                                             |

#### 🎧 日本語 TTS・ASMR（[shino369/japanese-tts-asmr](https://github.com/shino369/japanese-tts-asmr)）

音声を WAV ファイルに仕上げるには、`japanese-tts-asmr` をインストールしてください。付属の 4 つの Node.js ツールで、ボイスファイルの作成、セリフの一括合成、各テイクの音割れや音声の途切れのチェック、48 kHz のマスター音源の作成ができます。[デモ音声を聴く](https://shino369.github.io/japanese-tts-asmr/)。

```bash
pnpm plugin add --url shino369/japanese-tts-asmr --skill japanese-tts-asmr
```

このツールキットは E-chan がなくても動作します。リアルタイムの朗読にアバターの動きを同期させるには、後述の E-chan の `asmr` スキルを使ってください。

#### 🎭 Live2D From Image（[shino369/live2d-from-image](https://github.com/shino369/live2d-from-image)、MIT）

イラスト、パーツごとに分けた PNG、レイヤー付き PSD から Live2D Cubism 5 モデル（`.moc3`）を作成します。VTube Studio 用のパッケージを書き出したり、WebGL ビューアーでモデルの動きを確認したりできます。ビューアーではカメラによるトラッキングも有効にできます。[ライブデモを試す](https://shino369.github.io/live2d-from-image/)。

```bash
pnpm plugin add --url shino369/live2d-from-image --skill live2d-from-image
```

#### 🎙️ 音声・デスクトップアバター（[shino369/echan](https://github.com/shino369/echan)、MIT）

フックプラグイン `kyoten-voice` は非推奨になりました。代わりに `echan` を使ってください。エージェントの日本語返答をローカルで読み上げ（Drama-3-Japanese または Irodori-TTS）、リップシンク・セリフ枠・作業へのリアクションを備えた透過・常時最前面の Live2D デスクトップアバターを表示します。音声とアバターは個別にオン・オフできます。プラグインは `echan` のフックと 2 つのスキル（アバター操作の `echan` と、囁き ASMR・朗読台本の `asmr`）をまとめて追加します:

```bash
pnpm plugin add --url shino369/echan --hook echan --skill echan asmr
pnpm plugin run echan setup --clone <dir>   # an existing clone, or where to clone it
pnpm plugin run echan fetch                 # the E-chan model (verified against assets.json)
pnpm plugin run echan voice on              # and/or avatar on
```

コードは MIT ライセンスです。E-chan のモデルとアートワークは個人・非商用利用のみです。詳細は [echan の README](https://github.com/shino369/echan#kyoten-hook-and-skill) を参照してください。

#### 🌐 ブラウザ・Web

| スキル           | 概要                                                                                             | 取得元                                                                                                                  | クレジット  |
| ---------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ----------- |
| `agent-browser`  | ブラウザ自動化 CLI（ページ遷移、フォーム入力、スクリーンショット、スクレイピング、アプリ検証）。 | [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser)（`pnpm install` が npm パッケージからリンク） | Vercel Labs |
| `browser-use`    | CDP 経由の直接ブラウザ制御（自動化、スクレイピング、スクリーンショット）。                       | [browser-use/browser-use](https://github.com/browser-use/browser-use)                                                   | Browser Use |
| `playwright-cli` | Playwright によるブラウザ自動化と E2E テストワークフロー。                                       | [microsoft/playwright-cli](https://github.com/microsoft/playwright-cli)                                                 | Microsoft   |

> ブラウザツールの使い分けは `AGENTS.md` §8 で定義しています。アドホックな操作は `agent-browser` を標準とし、自律操作・Python・実 Chrome・クラウド実行は `browser-use`、Playwright は E2E テスト専用としています。

#### 🎨 メタ・ツール

| スキル          | 概要                                                   | 取得元                                                    | クレジット |
| --------------- | ------------------------------------------------------ | --------------------------------------------------------- | ---------- |
| `skill-creator` | エージェントスキルの作成、編集、ベンチマーク、最適化。 | [anthropics/skills](https://github.com/anthropics/skills) | Anthropic  |

個人用のスキルは `pnpm plugin add --url <owner/repo> --skill <name>` でインストールすると、ローカルのロックファイルに記録されます。

### ⚙️ スキルの管理

プロジェクト固有スキルは `.agents/skills/` に配置され、このリポジトリにコミットされます。新しく追加する場合は、`.agents/skills/workspace-setup/SKILL.md` の「Adding a project-owned skill」の手順に従ってください。

クローン内のスキル、サブエージェント、フックは `pnpm plugin` で管理します。インストール先と権限については[プラグインガイド](docs/plugins.md)を参照してください。

```bash
pnpm plugin sync                                        # install everything in both skills locks, link skills, re-write plugin agents
pnpm plugin add --url <owner/repo> --skill <name>...    # install opt-in skills locally (skills-lock.local.json)
pnpm plugin add --dir <folder> --agent <name> --hook <name>  # your own subagents and hooks (docs/plugins.md)
pnpm plugin list                                        # skills, agents, and hooks, and where each reaches
pnpm plugin remove --skill <name>                       # uninstall (moved to tasks/.trash/ for 7 days)
pnpm plugin run <hook> [args…]                          # run a hook plugin's own CLI (its "cli" in hook.json)
pnpm plugin list --skill                                # show skills and their sources
```

`pnpm plugin sync` は `.agents/skills/` の各スキルを `.claude/skills/` にリンクします。Windows ではディレクトリジャンクションも使えます。ローカルで追加したスキルは `kyoten update` 後も残ります。ワークスペースの既定のスキルを変更するときだけ `skills-lock.json` をコミットしてください。

### 🔧 スキルのランタイム要件

ほとんどのスキルは指示ファイルのみで構成されますが、以下のスキルにはローカルランタイムが必要です：

| スキル                                          | ランタイム                                                                                          | 確認・インストール方法                                                                                                                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-browser`                                 | `agent-browser` CLI                                                                                 | `pnpm exec agent-browser --version`。初回に `pnpm exec agent-browser install` を実行後、`pnpm exec agent-browser ...` を使用 (devDependency)                                                        |
| `browser-use`                                   | `browser-use` CLI                                                                                   | `browser-use --version`。`uv tool install --python 3.12 browser-use` でインストール                                                                                                                 |
| `playwright-cli`                                | ローカル Playwright                                                                                 | `pnpm exec playwright --version`。`pnpm exec playwright cli ...` で実行                                                                                                                             |
| `skill-creator`                                 | Python 3.12 + PyYAML                                                                                | スキルディレクトリから `uv run --with pyyaml --python 3.12 python ...` を実行                                                                                                                       |
| `transparent-background` _（任意）_             | `uv` >= 0.9.17 (Python 3.12 + Pillow, NumPy, SciPy)                                                 | 信頼できるフォルダから `.agents/skills/transparent-background/SKILL.md` のバージョン固定済み `ia` ヘルパーを実行 (`ia --help`)                                                                      |
| `game-image-extraction` _（任意）_              | `uv` >= 0.9.17 (Python 3.12 + Pillow、任意で `UnityPy`)                                             | 信頼できるフォルダから `.agents/skills/game-image-extraction/SKILL.md` のバージョン固定済み `ge` / `geu` ヘルパーを実行 (`ge --help`)                                                               |
| `psd-flats-cleanup` _（任意）_                  | `uv` >= 0.9.17 (Python 3.12 + `psd-tools`, Pillow, NumPy, SciPy)                                    | 信頼できるフォルダから `.agents/skills/psd-flats-cleanup/SKILL.md` のバージョン固定済み `pfc` ヘルパーを実行 (`pfc --help`)                                                                         |
| `japanese-tts` / `japanese-tts-asmr` _（任意）_ | `speech.cpp` または `irodori-cpu` と対応する音声モデル。ASMR ツールには Node.js 24 以上も必要です。 | `speech --version` または `irodori-cpu options MODEL --json` と、`node --version` で確認します。                                                                                                    |
| `live2d-from-image` _（任意）_                  | `uv` >= 0.9.17、Python 3.12、PSD2Live 3.8.4+、Node.js 24+                                           | イラストをローカルでパーツに分ける場合は See-through も使います。[セットアップと書き出し方法](https://github.com/shino369/live2d-from-image#take-one-path-through-the-pipeline)を参照してください。 |
| `echan` / `asmr` _（任意）_                     | ローカル音声またはアバターを使える E-chan                                                           | `pnpm plugin run echan setup --clone <dir>` でインストール状況を確認します。                                                                                                                        |
| `dependency-update`                             | `gh` CLI                                                                                            | `gh --version`。<https://cli.github.com/> からインストール（PR への添付にも使用）                                                                                                                   |
| Playwright E2E                                  | Chromium                                                                                            | `pnpm exec playwright install chromium`                                                                                                                                                             |

このワークスペースでは `npm` コマンドがブロックされています。単発の CLI には `pnpm dlx`、プロジェクトローカルのバイナリには `pnpm add -D` と `pnpm exec`、Python CLI には `uv tool` または `uvx` を使用してください。グローバルインストールはワークスペースのロックファイルとサプライチェーン設定をバイパスしてしまうため、`pnpm add -g` は使用しないでください。

`browser-use` スキルは [browser-use/browser-use](https://github.com/browser-use/browser-use) から提供されており、対応する `browser-use` CLI（固定バージョンの依存関係として `browser-harness` を導入）が必要です。`agent-browser` スキルはグローバルシムがインストールされないため、`pnpm exec agent-browser ...` 経由で呼び出します。

ローカルの Chrome にアタッチするブラウザスキルには CDP エンドポイントが必要です。`chrome://inspect/#remote-debugging` を有効にするか、`--remote-debugging-port=9222 --user-data-dir=<profile>` を付けて分離プロファイルで Chrome を起動し、`browser-use` 用に `BU_CDP_URL=http://127.0.0.1:9222` を設定してください。

## 🎭 エージェントとルール

### ロールプロンプト (`.claude/agents/`)

正規のロールプロンプトは `.claude/agents/*.md` に配置され、`pnpm harness sync` によって `.codex/agents/*.toml` および `.agents/agents/*.md` へ同期されます：

| エージェント            | 役割                                                                              |
| ----------------------- | --------------------------------------------------------------------------------- |
| `planner`               | ゴールを依存関係付きの小さく検証可能なステップへ分解 (`pnpm task`)。              |
| `verifier`              | 独立した PASS/FAIL 判定（検証の実行、受け入れ基準・テストの確認）。               |
| `reviewer`              | ブリーフのみを用いたクリーンコンテキスト・レビューとトリアージ向け指摘の作成。    |
| `security-reviewer`     | セキュリティ特化レビュー（認証、インジェクション、XSS、シークレット、依存関係）。 |
| `test-runner`           | テストの実行および失敗箇所・カバレッジの報告。                                    |
| `trilingual-translator` | EN / JA / zh-TW の 3 言語翻訳（初訳・校正・仕上げの各ロールに対応）。             |

### パス限定ルール (`.claude/rules/`)

常時適用するガイドラインは、すべてのハーネスが参照できるよう `AGENTS.md` に記述しています。`.claude/rules/` にはパス限定のルールを配置しており、Claude Code が自動で読み込むほか、他のエージェントも `AGENTS.md` の指示に従って参照します：

| ルール                | 適用範囲       | 目的                                               |
| --------------------- | -------------- | -------------------------------------------------- |
| `testing`             | テストファイル | Vitest、カバレッジの下限 95%、モックの方針。       |
| `working-with-script` | スクリプト     | Node.js 優先のスクリプト設計、エラー処理、テスト。 |

## 🪝 フック

<p align="center">
  <img src="./docs/images/kyoten-hooks.png" alt="Stop フックとバックグラウンドの vitest --coverage のロック衝突を笑顔で説明するキャラクター" width="400" />
</p>

共通のフックロジックは `utils/harness/hooks.js` と `.claude/hooks/` に配置されており、`pnpm harness sync` を通じて Claude Code、Codex、Antigravity CLI、DSH に組み込まれます：

| フック                 | イベント                                                                             | 目的                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `session_start.js`     | `SessionStart`                                                                       | アクティブタスクの再開ブリーフと利用可能なツールサマリーを注入。             |
| `pre_compact.js`       | `PreCompact`                                                                         | タスクの `NOTES.md` にチェックポイントを追記。                               |
| `task_loop.js`         | `Stop`, `UserPromptSubmit`                                                           | インナーループ（検証を実行し、クリーンコンテキスト・レビューループへ誘導）。 |
| `context_monitor.js`   | `UserPromptSubmit`                                                                   | コンテキストウィンドウ使用率が 20% / 40% / 60% に達した際に警告。            |
| `audit_logger.js`      | `PostToolUse` (`*`)                                                                  | ツール使用履歴を `logs/<YYYYMMDD>/logging.jsonl` に記録。                    |
| `auto_format.js`       | `PostToolUse` (`Edit\|Write`)                                                        | 編集したファイルに Prettier を自動実行。                                     |
| `guard.js`             | `PreToolUse`                                                                         | シークレットアクセス、`rm`、`npm`、破壊的な git コマンドをブロック。         |
| `utils/memory/hook.js` | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUseFailure`, `SessionEnd` | メモリのコアブロック注入、プロンプト／失敗時の想起、通知、抽出。             |

コンテキストモニターのデフォルトは 1M トークンウィンドウです。変更する場合は `CLAUDE_CONTEXT_WINDOW` を設定してください。

## 🌍 翻訳

エージェントに翻訳を依頼するか、`trilingual-translator` サブエージェントを呼び出してください。`translation-expertise` スキルにより、ハウススタイル、1:1 の構造一致ルール、日本語・台湾華語 (zh-TW) の用語トラップ対策が適用されます：

- 英語 ↔ 日本語（`日本語`）↔ 繁体字中国語（`繁體中文`、台湾標準がデフォルト）
- 任意の 3 段階ワークフロー（**初訳 → 校正 → 仕上げ**）に対応し、下書きはタスク内の `translated/` フォルダへ出力
- ファイルおよび URL ソースに対応：静的ページにはフェッチツール、JS を多用するページには `agent-browser` または `browser-use` を使用（Playwright は E2E テスト専用）

## 🧪 テスト

ユニットテストおよび統合テストには **Vitest** を使用します。`utils/`、`.claude/hooks/`、プロジェクト固有の `.agents/skills/` を含む計測対象全体で、ステートメント、分岐、関数、行のカバレッジの下限をそれぞれ **95%** に設定しています。

```bash
pnpm test
pnpm test:coverage   # enforces the 95% coverage floor
```

テスト規約は `.claude/rules/testing.md` に、より詳しいガイドは `docs/testing/` にまとめています。

現在のコミットをパックして、モックのエージェント CLI でランチャーを検証するには `pnpm test:e2e` を実行します。ランチャーのテストスイートは **Playwright** テストランナーを使用しますが、ブラウザなしで動作します。

## 🛡️ セキュリティと設定

### 📦 パッケージ管理

pnpm **12.14.0** は `packageManager` で固定されており、`engines.pnpm` および `engineStrict` によって強制されます。すべての開発依存パッケージは `dev` カタログで管理します：

```bash
pnpm add -D some-package --save-catalog-name=dev
```

`pnpm-workspace.yaml` におけるサプライチェーン強化設定：

- `minimumReleaseAge: 10080` — 新しいパッケージバージョンを採用する前に 7 日間の待機期間を設けます
- `strictPeerDependencies: true`
- `engineStrict: true`
- `ignoreScripts: true` と明示的な `allowBuilds` (`esbuild: true`, `agent-browser: false`)
- `trustPolicy: no-downgrade`

### 🔐 権限とガードレール

ワークスペースの権限は `.claude/settings.json` で設定され、`utils/harness/hooks.js` によって各ハーネスへ反映されます：

- **許可される操作**：`pnpm` コマンド（取り消し可能な `pnpm task rm` を含む）、ローカルの git 操作 (`status`, `diff`, `log`, `add`, `commit`, `switch -c`, `checkout -b`, `rev-parse`, `show`)、リポジトリ内スクリプト (`utils/`, `.claude/hooks/`, `.agents/skills/`) に限定した `node` 実行、および基本的なディレクトリ確認 (`ls`, `dir`, `cd`, `pwd`, `echo`, `type`, `mkdir`)。任意の `python`、`node`、`cat`、`curl` は事前許可されていません。
- エージェントは**ユーザーから依頼があった場合にのみ `git push` を実行します**。通常のプッシュでは、ワークスペースが追加の確認を求めることはありません。
- `git rebase`、`git merge`、`kill -9`、`pkill`、`killall` の実行には**確認が必要です**。
- **禁止される操作**：シークレットファイル (`.env*`, `secrets/`, `*.pem`, `*.key`, `credentials.json`, `~/.ssh/`, `~/.aws/`) へのアクセス、`rm`（代わりに `pnpm task rm` を使用してください。ファイルを 7 日間 `tasks/.trash/` へ退避します）、`npm`、`sudo` や管理者コマンド、破壊的な git 操作 (`force push`, `reset --hard`, `clean -fd`, `branch -D`, `tag -d`)、および `pnpm publish`。

マシン固有の上書き設定は `.claude/settings.local.json`（git 管理外）に記述してください。

### 🔌 MCP サーバー

MCP サーバー設定にはマシン固有のパスや認証情報が含まれやすいため、`pnpm harness sync` では同期せず、エージェントごとに管理します：

- **Claude Code (`claude` / `dscc`)**：ワークスペースローカルの MCP 設定は `.mcp.json`（git 管理外、npm パッケージからも除外）に配置します。`.mcp.json.example` をコピーし、お使いのマシンに合わせてパスを調整してください。
- **Codex (`codex`)**：Codex 自身の MCP 設定（`codex mcp add …` / `~/.codex/config.toml`）を使用します。※ Codex に MCP サーバーが 1 つでも設定されている場合、ツール隔離のため Codex 上のバックグラウンドメモリジョブは安全に停止します。`pnpm memory set --extract-agent claude`（または `agy` / `dsh`）で別エージェントへ切り替えてください。
- **Antigravity CLI (`agy`) / DeepSeek Harness (`dsh`)**：それぞれのツール固有のユーザー設定またはプロファイル設定で MCP サーバーを構成してください。

## 🤝 コントリビューション

個人用のワークスペースではありますが、フォーク、アイデア、改善提案はいつでも歓迎します！PR を作成する前に、`pnpm check` がパスすることを確認してください。

外部スキルは skills.sh (`skills-lock.json`) で管理されており、プロジェクト固有スキルは `.agents/skills/` に配置されています。

## 💖 クレジット

- **外部スキル**：[skills.sh](https://skills.sh) エコシステムを利用し、[vercel-labs/skills](https://github.com/vercel-labs/skills) でインストールしています。個別の作者は上記の表に記載しています。
- **対応ハーネス**：[Claude Code](https://claude.com/claude-code)、[Codex](https://openai.com/codex/)、[Antigravity CLI](https://antigravity.google/docs/cli/reference)、および [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

## 📄 ライセンス

Kyoten のソフトウェアとドキュメントの本文には [ISC ライセンス](./LICENSE)が適用されます。外部スキルはそれぞれのライセンスに基づいて別途配布されます。

**キャラクターイラスト**には[個別の利用条件](./LICENSE)があります。DeepSeek-chan は、上善无形が創作したクジラの女の子を ZipZipPipe がアレンジしたキャラクターです。Kyoten で描き直した DeepSeek-chan にも [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) が適用されます。ほかのキャラクターの原案は ZipZipPipe によるものです。エーちゃんは ZipZipPipe の Gemini-chan をもとに shino369 がリデザインし、その独自の創作部分に関するすべての権利を shino369 が留保します。
