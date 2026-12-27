<h1 align="center">DSH 会话同步</h1>

<p align="center"><strong>简体中文</strong> · <a href="README.en.md" lang="en">English</a></p>

<p align="center"><strong>找回散落在本机各个 Agent 里的会话，从上次停下的地方继续。</strong></p>

<p align="center">
  <a href="#quick-start">快速开始</a> ·
  <a href="#compatibility">适配来源</a> ·
  <a href="#history">导入范围</a> ·
  <a href="#sharing">共享</a> ·
  <a href="#privacy">隐私</a> ·
  <a href="#development">开发</a>
</p>

**「这件事我明明做过，当时用的是哪个 Agent 来着？」**

我们经常在几个 Agent 之间切换。用 Claude Code 讨论方案，用 Codex 写代码，再让 Gemini CLI 帮忙排查报错。做的是同一个项目，讨论却散落在好几处。

几周后，导出的报表又少了最后一天的数据。你记得上次和 AI 排查了半天，最后只改了一行时区配置。可要找回那段讨论，就得挨个翻历史记录。好不容易找到了，想换个 Agent 接着做，还得重新交代问题怎么复现、哪些办法试过、上次为什么这么改。

在 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 里打开 **会话同步 → 本机会话**，用项目名或会话标题就能一次搜索本机多个 Agent 的会话。找到那次讨论，[选好要保留的历史](#history)，再导入工作区。

这时，你在 DSH 里的第一句话就可以是「按上次的复现步骤，帮我补个测试，确认换个时区也不会漏掉最后一天的数据。」

本机导入保留原应用里的记录，**无需登录 GitHub，也不调用模型**。跨设备共享需要单独的 GitHub 私有仓库。

![固定侧栏中的本机会话、Git 同步设置和导入记录，以及各 Agent 的会话数和项目数](docs/images/agents.png)

*本机会话 · 示例数据*　这里只显示本机有会话的 Agent。选中 Agent 并展开项目，即可查看会话。

<a name="quick-start"></a>

## 导入第一条会话

想在导入后直接生成笔记和导图？请从 [DSH 秘书的联合启动步骤](https://github.com/yanpeng051821/dsh-secretary-plugin#with-importer) 开始。两个插件需要运行在同一个 DSH 实例中。

### 1. 启动插件

准备 Git、npm、Node.js `>=24.9.0` 和 DSH CLI `0.2.2-rc.5`。以下命令适用于 macOS 和 Linux。已有对应版本时跳过全局安装。若需保留其他版本的 DSH，请使用独立的 Node.js 环境。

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

打开终端打印的本机链接。默认端口为 `3082`，占用时可执行 `IMPORTER_PORT=3092 npm run dev`。按 `Ctrl+C` 停止。**启动链接包含认证令牌，请勿分享。**

### 2. 预览并打开会话

「会话同步」跟随 DSH 的语言设置。切换中英文时会保留当前搜索，原始会话内容保持不变。

桌面端的侧栏默认只显示图标。将鼠标移到侧栏可查看名称，点击图钉可固定展开。下次打开时会记住你的选择。

1. 进入「会话同步 → 本机会话」，选择 Agent 并展开项目。也可以直接搜索项目、会话标题或 ID。
2. 点击会话右侧的向下箭头。选定目标工作区，或用本机已有目录新建工作区。请避开共享仓库的镜像目录。
3. 选择导入范围，展开「导入详情与选项」，核对保留轮次、工具记录和凭据脱敏设置。
4. 点击「确认导入」，完成后点「打开会话」。下次可以从「导入记录」找回。

<a name="compatibility"></a>

## 哪些会话可以导入

先看**保存会话的应用**。例如，用 GLM 写代码时，历史可能保存在 ZCode，也可能保存在调用 GLM 的其他工具里。插件按应用读取记录，无法通过模型名称找到所有对话。

「本机会话」默认检查 **20 种本地来源**。点右上角 **＋** 打开来源列表，每页显示 7 项，可按应用或厂商搜索。**7 种办公对话**只读取逐个选中的文件。另有 **79 种来源**可按路径启用，启用后也可能检查该应用的默认位置。格式和版本限制见[适配器说明](ADAPTERS.md)。

| 厂商或产品 | 自动检查本机位置 | 手动添加办公文件 |
| --- | --- | --- |
| OpenAI | Codex（命令行和桌面端共用入口） | — |
| Anthropic | Claude Code（含采用相同项目格式的桌面端记录） | Claude 聊天 |
| Google | Gemini CLI | Gemini 聊天 |
| 腾讯 | WorkBuddy、CodeBuddy（CLI 和 IDE）、QClaw、工蜂 Copilot | — |
| OpenCode | OpenCode | — |
| 千问及相关工具 | Qwen Code、QwenPaw（含 CoPaw）、Qoder（含国内版和 QoderWork）、Open Code Review | 千问办公 |
| 月之暗面 | Kimi CLI、Kimi Work | Kimi Chat |
| 智谱 | ZCode 的 CLI 数据库 | 智谱清言（GLM） |
| 阶跃星辰 | Step Code | 阶跃 AI 桌面伙伴 |
| 字节跳动 | TRAE CLI（TraeX）、TRAE IDE 旧版存储 | 豆包工作 |
| 小米、心流 | MiMo Code、iFlow CLI | — |

TRAE IDE 还可手动指定已取得的明文 `database.db` 或 `decrypted.db`，插件不会解密数据库。QoderWork 的本机记录和千问办公的对话文件使用不同入口。

### 桌面端的会话在哪里

点 **＋** 可搜索 `Gemini 桌面版`、`Claude 桌面版` 或 `Codex Desktop`。Codex 和 Claude Code 的会话保存在受支持的本机目录时，直接在对应入口查找。点击会话名，展开「来源信息」。能识别客户端时，「客户端」会显示桌面端、命令行或 IDE。

普通 Gemini 和 Claude 聊天不会随命令行记录自动出现。在 **＋ → 全部** 中按文件类型选择入口。

- **一条多轮聊天**　选 **Gemini 聊天** 或 **Claude 聊天**，选择一个标明用户和助手的完整对话文件。插件只读选中的文件，不访问账号。
- **Google 导出**　在 [Google Takeout 的 My Activity 中选择 Gemini Apps](https://support.google.com/gemini/answer/16920332?hl=en)。解压后用 **Gemini Apps (Takeout)** 添加英文版 `MyActivity.html`。每条活动单独导入，无法重建多轮对话。
- **Claude 导出**　在 [Claude 的 Privacy → Export data](https://support.claude.com/en/articles/9450526-export-your-claude-data) 导出并解压，用 **Claude.ai (data export)** 添加 `conversations.json`，按会话导入。
- **Claude Cowork**　选择 **Claude Cowork**，添加本机 `local-agent-mode-sessions` 目录。

### 试导入一份办公对话

1. 在「本机会话」点 **＋ → 办公对话**，选择应用。可以先用[两轮读书会示例](docs/examples/office-chat.md)体验。
2. 填写文件在 DSH 所在电脑上的绝对路径，也可用 `~/` 表示主目录。点击「添加并探测」，展开「已选对话文件」预览导入。示例应显示 2 轮，最后的回答是「全程 40 分钟，下午 2 点 40 分结束。」
3. 在 **＋ → 已添加** 中可移除路径。移除会停止扫描并撤销相关待确认的共享操作。原文件、已导入的会话和此前上传的快照会保留。

<details>
<summary>查看来源选择器、文件格式和千问办公示例</summary>

<p align="center"><img width="514" src="docs/images/office.png" alt="办公对话来源选择器，可按应用或厂商搜索"></p>

办公对话仅读取你指定的文件，无需登录，不拉取云端历史。请每份文件保存一条对话，使用 UTF-8，最多 16 MiB、50,000 条消息，按用户和助手交替提供完整问答。TXT、Markdown 和 JSONL 文件另有 100,000 行的限制。

- **TXT 或 Markdown**　用「用户：」和「助手：」标明每条消息，或参考[标题式写法](docs/examples/office-chat.md)。粘贴时去掉账号信息、工具日志和私有推理。
- **[JSON](docs/examples/office-chat.json) 或 [JSONL](docs/examples/office-chat-sample.jsonl)**　消息含 `role` 和 `content`，角色为 `user`、`assistant`。可用消息数组、含 `messages` 的对象，或每行一个消息对象。
- **[千问办公历史响应](docs/examples/qwen-work-events.json)**　也可读取已保存的[应用会话历史](https://help.aliyun.com/zh/qwenwork/cn-developer-app-sessions-amwez92pv6dbodgzur9m13m98xekbd6p) JSON。多页时将同一会话从第一页起的所有响应按顺序放入数组。插件可以检查顺序和部分冲突，但无法从末页判断是否缺少前文。

</details>

<a name="history"></a>

## 选择导入范围

| 你的目标 | 选择 | 保留的内容 |
| --- | --- | --- |
| 回顾完整过程，或交给秘书整理 | **保留历史**（默认） | 尽量保留所有可读取的轮次。继续对话时，模型可能只加载上下文预算内的摘录。 |
| 快速接着最近的工作聊 | **轻量续聊** | 优先保留开头的请求和近期对话，中间内容可能省略。 |

来源只有索引、摘要或部分正文时，缺失的原文无法恢复。遇到「仅有索引」时，点击会话名，在「来源信息」里核对会话 ID、项目根目录和运行目录。如果知道正文存放在哪个目录，可以用「添加扫描路径」重新查找。各来源支持的格式见[适配器说明](ADAPTERS.md)。

<details>
<summary>查找缺失的会话、批量操作与重新导入</summary>

- 「本机 Agent」只列出有主会话的来源，每页最多 8 项，页码在底部居中显示。点右上角「＋」可查看全部支持的来源或添加路径。
- 首页搜索覆盖所有分页。进入 Agent 后仅搜索该来源。找不到记录时可点「添加扫描路径」。
- 项目每页 10 个，展开后每页 12 条会话，按最近活动排序。翻页按钮固定在列表下方。列表、搜索和数量统计均排除子代理和子会话，保留用户创建的分支。未分配项目的会话计入会话数，不增加项目数。
- 点「多选」勾选当前页的会话，再逐条预览和确认。已导入的会话可以点右上箭头打开，或展开后选「重新导入」。
- 来源未变时可打开已有会话。需要不同工作区或不同导入范围时选「另存为独立副本」。来源有更新时选「导入新版本」，原有对话仍会保留。

</details>

<details>
<summary>为什么平时用的 DSH 看不到刚导入的会话？</summary>

单独运行 `npm run dev` 使用 `.runtime/dsh-home` 和 `session-importer-dev` 配置。可用 `IMPORTER_DEV_HOME` 更改目录。这个实例会扫描本机的真实 Agent 历史，导入结果保存在当前实例内。

若需联动秘书，把 `dsh-session-importer-plugin` 与 `dsh-secretary-plugin` 放在同一个父目录下，分别执行 `npm ci` 和 `npm run build`。从秘书目录运行 `npm run dev:pair`，默认端口 `3091`，数据位于秘书目录的 `.runtime/pair-home`。在联合实例里导入后点击「用秘书整理」。分别运行两次 `npm run dev` 会打开两个独立实例。

</details>

<a name="sharing"></a>

## 在两台电脑之间共享

共享以会话快照为单位。上传方选中会话并确认上传，接收方拉取后自行决定是否导入。内容不变时跳过写入，更新后保留旧修订。目前没有自动双向同步、分叉合并或完整的版本历史浏览界面。

**两台电脑都要准备 Git 和 [GitHub CLI](https://cli.github.com/)**，并能访问 github.com。请使用独立的私有会话仓库，与插件源码仓库分开。接收方需要读权限，上传方还需要写权限。

### 连接私有仓库

1. 点击侧栏的「Git 同步设置」。未绑定仓库时会直接打开配置窗口。若尚未登录，点击「登录 GitHub」完成授权，也可以在运行 DSH 的电脑上执行 `gh auth login --web --hostname github.com`。
2. 在「GitHub 仓库地址」填写仓库的 HTTPS、SSH 地址或 `所有者/仓库名`。账号主页无法绑定。编辑「仓库名」时，地址会随之更新。
3. 已有仓库的根目录需要有效的 `dsh-session-importer.json`。没有合适的仓库时，点「新建私有仓库」并确认。
4. 点「测试连接」核对账号、仓库私有性、Git 读取权限、仓库声明和本机镜像。测试不会验证写权限。通过后在 5 分钟内点「绑定配置」。测试结果仅限一次绑定，修改配置、创建仓库或超时后需重新测试。以后可点「拉取更新」旁的设置图标更换仓库。

**找不到已有仓库？** 有匹配项时才会显示「选择已有仓库」。列表最多显示 8 个名称含 `session` 或独立单词 `dsh` 的个人私有仓库。组织仓库或未列出的仓库请直接填写地址。

「高级设置」里两项都可保留默认值。点击字段旁的感叹号可查看说明。

- **本机名称**会标在上传的会话上，仓库成员可见。可用「办公电脑」等别名，系统设备名保持不变。
- **本机镜像目录**存放共享仓库的本机副本，供拉取、浏览和上传会话使用。若要更改，请选专用空目录，避开项目和会话目录。

### 上传与接收

- **上传**　点击本机会话右侧的分享图标，核对目标和脱敏预览。展开「完整上传内容（JSON）」检查路径与工具记录，再点「上传到 GitHub 共享会话仓库」。多选后可点「批量共享」逐条确认。
- **接收**　在另一台电脑绑定同一仓库，进入「Git 同步设置 → 拉取更新」，按设备、Agent 和项目选择会话并预览导入。项目超过 6 个时可以搜索。切换项目保留会话搜索词，并回到第一页。

<a name="privacy"></a>

## 数据与隐私

- 本机导入默认开启凭据脱敏。原 Agent 的登录配置、执行权限和私有推理状态不会迁移到 DSH。
- 登录、测试和绑定都不会自动上传会话。新建仓库会写入声明文件，绑定后会保存本机镜像。请勿在仓库地址里填写令牌。
- 自动脱敏可能遗漏凭据或业务内容。快照仍可能含设备名、项目名、原始路径、仓库地址及工具输出。有读取权限的成员也能查看历史修订。**会话仓库应始终保持私有。**
- 续聊或交给秘书整理时，模型可能收到会话内容并产生费用。请先检查材料和模型设置。

<a name="development"></a>

## 开发与测试

DSH 插件标识为 `dsh-session-importer`。以下检查与 [CI](.github/workflows/verify.yml) 一致。构建会生成 `dist/host.mjs` 和 `dist/client.js`。

```sh
npm ci
npx tsc --noEmit
npm test
npm run build
```

单元测试和双设备测试使用临时仓库与测试数据，无需真实 GitHub 仓库或模型凭证。部分夹具含用于脱敏断言的模拟密钥。依赖外部样本的测试会在缺少样本时跳过。

仅复查 20 种本地来源和 7 种办公对话时，可执行 `node --test tests/local-short-sessions.test.ts tests/office-export.test.ts`。测试用合成短会话验证发现、DSH 事件转换和本地 Git 快照交换与读回。

<details>
<summary>运行浏览器测试</summary>

浏览器测试使用模拟接口与合成数据，无需启动 DSH、登录 GitHub 或读取个人会话。若已安装 Chrome，可用 `export CHROME_CHANNEL=chrome` 代替下载 Chromium。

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

也可以设置 `PLAYWRIGHT_MODULE` 和 `REACT_DOM_MODULE`，分别指向 Playwright 与 `react-dom/client` 的入口文件绝对路径。

</details>

<details>
<summary>独立归档 CLI，适用于 Claude Code 和 Codex</summary>

命令行工具可以独立于 DSH 运行。先登录 GitHub CLI，并把示例地址换成专用私有仓库。**对空仓库执行 `init` 会提交并推送声明文件。** 这一步不会上传会话。

```sh
npm run build:archive-cli
node dist/archive-cli.mjs init --remote https://github.com/OWNER/PRIVATE-ARCHIVE.git
node dist/archive-cli.mjs status --agents claude-code,codex --limit 10
```

`status` 会读取所选范围内的本机会话，将脱敏后的内容与本机镜像比对，不会拉取或上传。输出可能包含设备名、会话标题和路径，请勿公开。

**独立 CLI 可能包含子代理会话。** `publish --yes` 会重新计算范围，上传新增或有变化的会话。需要逐条确认时，请用插件界面的上传预览。

仓库根目录的声明固定 `repositoryId`、布局和写入策略。镜像按设备、来源和项目组织。

```text
dsh-session-importer.json
sessions/<machine-id>/<agent>/<project-slug>--<hash>/<lineage-id>/
  head.json
  revisions/<revision hash>.canonical.json
```

</details>

## 支持与许可

欢迎通过 GitHub Issues 报告问题或提出建议。项目初期仅接受受邀协作者的拉取请求（PR）。

参阅[设计与限制](DESIGN.md)、[适配器说明](ADAPTERS.md)和[贡献指南](CONTRIBUTING.md)。请用虚构会话复现问题。涉及凭据、脱敏或数据泄露时，请按[安全说明](SECURITY.md)私下反馈。

原创代码采用 [Apache-2.0](LICENSE) 许可。宿主和依赖的许可见[第三方声明](THIRD_PARTY_NOTICES.md)。
