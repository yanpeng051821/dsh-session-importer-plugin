<h1 align="center">DSH Session Importer</h1>

<p align="center"><a href="README.md" lang="zh-CN">简体中文</a> · <strong>English</strong></p>

<p align="center"><strong>Find past conversations across the AI agents on your computer and pick up where you left off.</strong></p>

<p align="center">
  <a href="#quick-start">Setup</a> ·
  <a href="#compatibility">Sources</a> ·
  <a href="#history">Import&nbsp;modes</a> ·
  <a href="#sharing">Sharing</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#development">Dev</a>
</p>

**“I know I’ve done this before. Which agent was I using?”**

You might plan a feature in Claude Code, write the code in Codex, and troubleshoot an error in Gemini CLI. Now the history of one project is spread across three different apps.

A few weeks later, the last day of data is missing from an exported report again. You remember spending hours tracking it down last time, only to change a single time zone setting. You dig through each app’s history to find that conversation. Even once you find it, switching agents means explaining how to reproduce the bug, what you tried, and why you made that change.

In [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness), open **Session Sync → Local sessions**. Search by project name or session title across the supported agents on your computer. Find the thread, [choose how much history to keep](#history), and import it into your workspace.

Your first message in DSH can be as simple as “Use the steps we followed last time to write a test. Make sure the report still includes the last day when we switch time zones.”

Local imports leave the original conversation intact and **require no GitHub sign-in or model calls**. Sharing across computers uses a separate private GitHub repository.

![Pinned sidebar with Local sessions, Git sync settings and Import history alongside session and project counts by agent](docs/images/agents.en.png)

*Local sessions with sample data.* Open an agent and expand a project to see its sessions. Only agents with local sessions appear here.

<a name="quick-start"></a>

## Import your first session

Want notes and a mind map after import? Start with the [paired setup in DSH Secretary](https://github.com/yanpeng051821/dsh-secretary-plugin/blob/main/README.en.md#with-importer). The two plugins must run in the same DSH instance.

### 1. Start the plugin

Use Git, npm, Node.js `>=24.9.0` and DSH CLI `0.2.2-rc.5`. The commands below assume a macOS or Linux shell. Skip the global install if you already have that CLI version. Use a separate Node.js environment if you need to keep another DSH version.

```sh
npm install --global @deepseek-ai/dsh@0.2.2-rc.5
```

```sh
git clone https://github.com/yanpeng051821/dsh-session-importer-plugin.git
cd dsh-session-importer-plugin
npm ci
npm run build
npm run dev
```

Open the local URL printed in the terminal. The default port is `3082`. If it is busy, try `IMPORTER_PORT=3092 npm run dev`. Press `Ctrl+C` to stop. **Keep the URL private. It contains an authentication token.**

### 2. Preview and open a session

Session Sync follows the language you choose in DSH. Switch between English and Chinese without losing your search or changing the original conversations.

On desktop, the sidebar shows only icons by default. Hover to see the labels, or click the pin to keep the sidebar open. The plugin remembers your choice.

1. Go to **Session Sync → Local sessions**. Select an agent and expand a project, or search by project, session title or ID.
2. Click the down arrow next to a session. Choose a destination workspace or create one from an existing local directory. Avoid the directory used to mirror your shared repository.
3. Choose an import mode. Expand **Import details and options** to review retained turns, tool records and credential redaction.
4. Click **Confirm import**, then **Open session**. Find it again under **Import history**.

<a name="compatibility"></a>

## Supported sources

Choose **the app that saved the conversation**. If you used GLM, for example, look for ZCode or the other client you used to call the model. The model name alone cannot locate your history.

**Local sessions** checks **20 local sources** by default. Select **+** to browse seven sources per page or search by product or vendor. The **7 office chat sources** read only files you select individually. You can enable **79 more sources** by adding a path. Once enabled, they may also check the app’s default locations. See the [adapter reference](ADAPTERS.md) for format and version limits.

| Vendor or product | Local locations checked automatically | Office chats added by file |
| --- | --- | --- |
| OpenAI | Codex (one entry for CLI and desktop) | — |
| Anthropic | Claude Code, including desktop sessions in the same project format | Claude Chat |
| Google | Gemini CLI | Gemini Chat |
| Tencent | WorkBuddy, CodeBuddy (CLI and IDE), QClaw, Gongfeng Copilot | — |
| OpenCode | OpenCode | — |
| Qwen and related tools | Qwen Code, QwenPaw (including CoPaw), Qoder (including Qoder CN and QoderWork), Open Code Review | Qwen Work |
| Moonshot | Kimi CLI, Kimi Work | Kimi Chat |
| Zhipu AI | ZCode CLI database | Zhipu Chat (GLM) |
| StepFun | Step Code | Step AI Desktop |
| ByteDance | TRAE CLI (TraeX), legacy TRAE IDE storage | Doubao Work |
| Xiaomi and iFlow | MiMo Code, iFlow CLI | — |

For TRAE IDE you can also select an existing plaintext `database.db` or `decrypted.db`. The plugin does not decrypt databases. Use Qoder for local QoderWork history and Qwen Work for office chat files.

### Where to find desktop sessions

Select **+** and search for `Gemini Desktop`, `Claude Desktop` or `Codex Desktop`. Look under **Codex** or **Claude Code** for sessions saved in supported local directories. Click a session title and expand **Source details**. When the record identifies a client, **Client** shows desktop, CLI or IDE.

The CLI scan does not pick up regular Gemini or Claude chats. Under **+ → All**, choose the entry that matches your file.

- For **a single multi-turn conversation**, select **Gemini Chat** or **Claude Chat**. Choose one complete transcript with user and assistant labels. The plugin reads only that file without accessing your account.
- For a **Google export**, [select Gemini Apps under My Activity in Google Takeout](https://support.google.com/gemini/answer/16920332?hl=en). Extract the archive and add the English `MyActivity.html` under **Gemini Apps (Takeout)**. Each activity imports separately, so the importer cannot reconstruct the full thread.
- For **Claude** history, [go to Privacy → Export data in Claude](https://support.claude.com/en/articles/9450526-export-your-claude-data). Extract the archive and add `conversations.json` under **Claude.ai (data export)** to import individual conversations.
- For **Claude Cowork**, add your local `local-agent-mode-sessions` directory.

### Try an office chat

1. In **Local sessions**, choose **+ → Office chats** and select an app. Try the [two-turn book club example](docs/examples/office-chat.json) first.
2. Enter the absolute file path on the machine running DSH. You can use `~/` for your home directory. Click **Add and scan**, expand **Selected chats** and preview the import. The example has two turns and ends at 2:40 pm.
3. Remove paths under **+ → Added**. Removal stops scanning that path and invalidates pending sharing confirmations for it. The source file, imported sessions and previously uploaded snapshots stay intact.

<details>
<summary>View the source picker, file formats and Qwen Work example</summary>

<p align="center"><img width="514" src="docs/images/office.en.png" alt="Office chat picker with search by app or vendor"></p>

Office chat imports read only the file you select. They do not sign in or fetch cloud history. Use one UTF-8 conversation per file, up to 16 MiB and 50,000 messages. Include complete pairs of alternating user and assistant messages. TXT, Markdown and JSONL files are also limited to 100,000 lines.

- **TXT or Markdown**. Start each message with `User:` or `Assistant:` or follow the [heading example](docs/examples/office-chat.md). Remove account details, tool logs and private reasoning before saving.
- **[JSON](docs/examples/office-chat.json) or [JSONL](docs/examples/office-chat-sample.jsonl)**. Each message has `role` and `content`. Roles are `user` and `assistant`. Use an array, an object containing `messages`, or one message object per line.
- **[Qwen Work event history](docs/examples/qwen-work-events.json)**. You can also select a saved [app session history response](https://help.aliyun.com/zh/qwenwork/cn-developer-app-sessions-amwez92pv6dbodgzur9m13m98xekbd6p) in JSON. For paginated results, supply an array of all responses for one session in order, starting at the first page. The importer can detect ordering errors and some conflicts but cannot tell from a final page whether earlier history is missing.

</details>

<a name="history"></a>

## Choose how much history to keep

| Goal | Mode | What you get |
| --- | --- | --- |
| Review earlier work or create notes in Secretary | **Keep history** (default) | Keeps as many readable turns as possible. The next model request may use only the excerpts that fit its context budget. |
| Continue recent work quickly | **Lightweight** | Prioritizes the opening request and recent conversation. Some middle turns may be omitted. |

If the source saved only an index, a summary or part of the conversation, the plugin cannot recover missing text. For **Index only**, click the session title and check **Source details** for the session ID, project root and working directory. If you know where the full conversation is stored, use **Add scan path** to search there. See the [adapter reference](ADAPTERS.md) for format coverage.

<details>
<summary>Find missing sessions, use bulk actions and import a new version</summary>

- **Local agents** lists only sources with top-level sessions, up to eight per page. Page controls are centered at the bottom. Use **+** at the top right to browse all supported sources or add a path.
- Search on the home screen covers every page. Inside an agent it stays within that source. Use **Add scan path** to include another location.
- Each page lists 10 projects or 12 sessions within an expanded project, sorted by recent activity. Pagination stays at the bottom. Lists, searches and counts exclude child and subagent sessions while retaining user-created forks. Unassigned sessions count toward the session total without adding a project.
- Click **Select**, choose sessions on the current page, then preview and confirm each one. Use the up-right arrow to open an imported session, or expand it and choose **Reimport**.
- If the source is unchanged, open the existing session. Choose **Save a separate copy** for a different workspace or import mode. If the source changed, **Import new version** keeps the earlier conversation available.

</details>

<details>
<summary>Why is the import missing from my usual DSH instance?</summary>

Standalone `npm run dev` uses the `session-importer-dev` profile under `.runtime/dsh-home`. Override this directory with `IMPORTER_DEV_HOME`. This instance can discover real agent history on your computer. Imported sessions stay in that instance.

For Secretary integration, place `dsh-session-importer-plugin` and `dsh-secretary-plugin` side by side. Run `npm ci` and `npm run build` in each. From the Secretary directory run `npm run dev:pair`. It defaults to port `3091` and stores data under Secretary's `.runtime/pair-home`. Import inside the paired instance and click **Create notes**. Running `npm run dev` separately in each repository starts two isolated instances.

</details>

<a name="sharing"></a>

## Share a snapshot across computers

Select and upload a session, then fetch it on another computer and decide whether to import it. Unchanged content is skipped. Updates preserve earlier revisions. There is no automatic two-way sync, branch merging or full revision browser.

**Both computers need Git and [GitHub CLI](https://cli.github.com/)** with access to github.com. Use a dedicated private repository for session data. Keep it separate from the plugin source. Recipients need read access. Uploaders also need write access.

### Connect a private repository

1. Select **Git sync settings** in the sidebar. If no repository is linked, the setup dialog opens directly. If signed out, click **Sign in to GitHub** or run `gh auth login --web --hostname github.com` on the computer hosting DSH.
2. Under **GitHub repository**, enter the repository’s HTTPS URL, SSH URL or `owner/repo`. An account URL won’t work. Editing **Repository name** updates the URL.
3. An existing repository needs a valid `dsh-session-importer.json` at its root. To start fresh, click **Create private repository** and confirm.
4. Click **Test connection** to check the account, repository visibility, Git read access, repository declaration and local mirror. The test does not check write access. After a successful test, click **Connect** within five minutes. Each test is valid for one connection. Test again if you change the settings, create a repository or let the result expire. To switch repositories later, use the settings icon next to **Pull**.

**Can’t find your repository?** The **Choose repository** button appears only when there are matches. It lists up to eight private repositories you own whose names contain `session` or the standalone word `dsh`. For an organization repository or one missing from the list, enter its URL directly.

You can keep both defaults under **Advanced**. Click the exclamation mark next to either field for help.

- **Device name** identifies this computer on uploaded sessions. Repository members can see it. Use an alias like `Office laptop` without renaming the computer.
- **Local mirror folder** holds the repository copy used to fetch, browse and upload sessions. If you change it, choose a dedicated empty directory outside your projects and session folders.

### Upload and receive

- **Upload.** Click the share icon on a local session. Check the destination and redacted preview. Expand **Full upload (JSON)** to inspect paths and tool records before clicking **Upload to GitHub**. For multiple sessions, use **Share selected** and confirm each one.
- **Receive.** Connect the same repository on the other computer. Choose **Git sync settings → Pull**, find a session by device, agent and project, then preview the import. The project picker supports search above six projects. Switching projects keeps your session search and returns to page one.

<a name="privacy"></a>

## Data and privacy

- Local import enables credential redaction by default. The agent's sign-in settings, execution permissions and private reasoning state do not transfer to DSH.
- Signing in, testing and connecting do not upload sessions. Creating a repository writes a declaration file. Connecting stores a local mirror. Never put a token in the repository URL.
- Redaction can miss credentials or business information. Snapshots may contain device and project names, original paths, repository URLs and tool output. Anyone with read access can also see older revisions. **Keep the session repository private.**
- Continuing a conversation or generating notes can send content to a model and incur charges. Check the material and model settings first.

<a name="development"></a>

## Develop and test

The DSH plugin ID is `dsh-session-importer`. The commands below mirror [CI](.github/workflows/verify.yml). The build produces `dist/host.mjs` and `dist/client.js`.

```sh
npm ci
npx tsc --noEmit
npm test
npm run build
```

Unit and two-device tests use temporary repositories and test data. No real GitHub repository or model credentials are required. Some fixtures contain fake credentials to test redaction. Tests that rely on external samples are skipped when those samples are unavailable.

Run `node --test tests/local-short-sessions.test.ts tests/office-export.test.ts` to focus on the 20 local sources and 7 office chat sources. These tests use synthetic conversations to check discovery, conversion to DSH events, and writing and reading snapshots through local Git repositories.

<details>
<summary>Run browser tests</summary>

These tests use mock APIs and synthetic data. They need no running DSH instance, GitHub sign-in or personal sessions. If Chrome is already installed, use `export CHROME_CHANNEL=chrome` in place of the Chromium download.

```sh
REACT_VERSION=$(node -p 'require("react/package.json").version')
npm install --no-save --package-lock=false playwright "react-dom@$REACT_VERSION"
npx playwright install chromium

node scripts/test-local-workbench-ui.mjs
node scripts/test-project-pages-ui.mjs
node scripts/test-import-pages-ui.mjs
node scripts/test-import-result-ui.mjs
node scripts/test-coverage-preview-ui.mjs
node scripts/test-workflow-ui.mjs
node scripts/test-setup-resume-ui.mjs
node tests/github-setup-browser.mjs
node tests/agent-icons-browser.mjs
node tests/source-dialog-browser.mjs
node tests/locale-browser.mjs
```

To reuse external dependencies, set `PLAYWRIGHT_MODULE` and `REACT_DOM_MODULE` to the absolute paths of the Playwright and `react-dom/client` entry points.

</details>

<details>
<summary>Standalone archive CLI for Claude Code and Codex</summary>

The CLI works without a running DSH instance. Sign in with GitHub CLI and replace the example URL with your dedicated private repository. **On an empty repository, `init` commits and pushes a declaration file.** This step does not upload sessions.

```sh
npm run build:archive-cli
node dist/archive-cli.mjs init --remote https://github.com/OWNER/PRIVATE-ARCHIVE.git
node dist/archive-cli.mjs status --agents claude-code,codex --limit 10
```

`status` reads the selected local sessions and compares redacted copies with the local mirror. It does not fetch or upload. Keep its output private because it may include device names, session titles and paths.

**The standalone CLI may include subagent sessions.** `publish --yes` recalculates the selection and uploads new or changed sessions. Use the plugin’s upload preview to review each session individually.

The root declaration fixes the `repositoryId`, layout and write policy. The mirror groups snapshots by device, source and project.

```text
dsh-session-importer.json
sessions/<machine-id>/<agent>/<project-slug>--<hash>/<lineage-id>/
  head.json
  revisions/<revision hash>.canonical.json
```

</details>

## Support and license

Report bugs and suggest improvements in GitHub Issues. For now, only invited collaborators can open pull requests.

See the [design notes](DESIGN.md), [adapter reference](ADAPTERS.md) and [contribution guide](CONTRIBUTING.md). Use synthetic sessions in bug reports. Report credential exposure, redaction failures and data leaks privately through the [security policy](SECURITY.md).

Original code is licensed under [Apache-2.0](LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.md) for the host and dependencies.
