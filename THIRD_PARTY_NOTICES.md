# DSH 会话同步 · 第三方软件声明

本插件的原创代码采用 [Apache-2.0](LICENSE)。以下组件各自保留原许可。此清单对应源码仓库的 [直接依赖](package.json) 及 [锁定版本](package-lock.json)。包名链接指向上游项目。表中声明文件的路径相对于 `node_modules/<包名>/`。

## 运行依赖

| 组件 | 版本 | 许可或使用条款 | 包内声明 |
| --- | --- | --- | --- |
| [@anthropic-ai/claude-agent-sdk](https://github.com/anthropics/claude-agent-sdk-typescript) | 0.3.335 | Anthropic 自有条款 | `package.json`、`README.md`、`LICENSE.md` |
| [@bufbuild/protobuf](https://github.com/bufbuild/protobuf-es) | 2.17.0 | Apache-2.0 AND BSD-3-Clause | `package.json` 及文件头声明 |
| [@deepseek-ai/dsh-session](https://github.com/deepseek-ai/deepseek-harness) | 0.2.2-rc.5 | MIT | `LICENSE` |
| [@deepseek-ai/dsh-session-format-catalog](https://github.com/deepseek-ai/deepseek-harness) | 0.2.2-rc.5 | MIT | `LICENSE` |
| [lucide-react](https://github.com/lucide-icons/lucide) | 1.82.0 | ISC，部分衍生图标另含 MIT 声明 | `LICENSE` |
| [parse5](https://github.com/inikulin/parse5) | 8.1.1 | MIT | `LICENSE` |
| [smol-toml](https://github.com/squirrelchat/smol-toml) | 1.9.1 | BSD-3-Clause | `LICENSE` |
| [stream-json](https://github.com/uhop/stream-json) | 3.9.0 | BSD-3-Clause | `LICENSE` |
| [yaml](https://github.com/eemeli/yaml) | 2.9.1 | ISC | `LICENSE` |
| [yauzl](https://github.com/thejoshwolfe/yauzl) | 3.4.0 | MIT | `LICENSE` |

**Claude Agent SDK** 由 Anthropic PBC 提供。该版本的许可字段为 `SEE LICENSE IN README.md`，`LICENSE.md` 指向 [Anthropic 的适用协议](https://code.claude.com/docs/en/legal-and-compliance)。该 SDK 会随依赖安装。[Claude 上下文适配器](src/adapters/claude-context.ts) 在恢复含压缩边界的会话时动态加载它。[宿主构建](scripts/build.mjs) 和 [归档 CLI 构建](scripts/build-archive-cli.mjs) 均将 SDK 标为外部依赖。若另行分发 SDK、随包的可执行文件或预装环境，请先核对其使用和分发条款。

**Protobuf-ES** 包含分别受两项许可覆盖的代码。可查看 `dist/esm/index.js` 中 Buf Technologies 的 Apache-2.0 声明和 `dist/esm/wire/varint.js` 中 Google 的 BSD-3-Clause 声明。

**Lucide** 的 `LICENSE` 同时列出 Lucide Icons and Contributors 的 ISC 声明和源自 Feather 的图标清单及 Cole Bemis 的 MIT 声明。分发图标时请保留这两部分。

## 本机 Agent 图标

[本机图标](src/client/icons) 随前端打包，仅用于识别来源，不向外部服务请求图片。[图标映射](src/client/agent-icon.tsx) 中部分产品共用品牌标识。开源版的 QClaw 使用腾讯标识，工蜂 Copilot 使用 CodeBuddy 标识。其余未配备品牌标识的来源使用 Lucide 功能图标。各品牌商标归相应权利人所有。

- [QwenPaw 图标](src/client/icons/qwenpaw-symbol.svg) 原样取自 [AgentScope 团队的 QwenPaw 项目](https://github.com/agentscope-ai/QwenPaw/blob/6aa48cfc63eddc166eb44b19257c5974408a9d04/website/public/qwenpaw-symbol.svg)。[上游许可](https://github.com/agentscope-ai/QwenPaw/blob/6aa48cfc63eddc166eb44b19257c5974408a9d04/LICENSE) 为 Apache-2.0，许可全文见 [LICENSE](LICENSE)。
- [Open Code Review 图标](src/client/icons/open-code-review.svg) 原样取自 [Alibaba Open Code Review](https://github.com/alibaba/open-code-review/blob/e3142916961c8c74e5dfcf2b83090ef9bc9deac6/pages/logo.svg)。[上游许可](https://github.com/alibaba/open-code-review/blob/e3142916961c8c74e5dfcf2b83090ef9bc9deac6/LICENSE) 为 Apache-2.0，许可全文见 [LICENSE](LICENSE)。
- `docker.svg`、`posit.svg`、`warp.svg` 和 `zedindustries.svg` 原样取自 [Simple Icons 16.42.0](https://github.com/simple-icons/simple-icons/tree/16.42.0/icons)，适用 [CC0-1.0](https://github.com/simple-icons/simple-icons/blob/16.42.0/LICENSE.md)。
- [iFlow CLI 图标](src/client/icons/iflow-cli.png) 原样取自 [iFlow CLI Action](https://github.com/iflow-ai/iflow-cli-action/blob/2ad09ffc4ec4301bc61078c5c06dcbd9f71b6512/assets/icon.png)，适用[上游 MIT 许可](https://github.com/iflow-ai/iflow-cli-action/blob/2ad09ffc4ec4301bc61078c5c06dcbd9f71b6512/LICENSE)，全文见下方。
- 其余 SVG 图标原样取自 [Lobe Icons](https://github.com/lobehub/lobe-icons) 的 [@lobehub/icons-static-svg 1.107.0](https://www.npmjs.com/package/@lobehub/icons-static-svg/v/1.107.0)，适用以下 MIT 许可。

```text
MIT License

Copyright (c) 2023 LobeHub
Copyright (c) 2025 iflow-ai-community & contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 构建和类型声明

| 组件 | 版本 | 许可 | 包内声明 |
| --- | --- | --- | --- |
| [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped) | 26.6.11 | MIT | `LICENSE` |
| [@types/react](https://github.com/DefinitelyTyped/DefinitelyTyped) | 19.3.3 | MIT | `LICENSE` |
| [@types/yauzl](https://github.com/DefinitelyTyped/DefinitelyTyped) | 3.4.0 | MIT | `LICENSE` |
| [esbuild](https://github.com/evanw/esbuild) | 0.28.2 | MIT | `LICENSE.md` |
| [typescript](https://github.com/microsoft/TypeScript) | 5.9.3 | Apache-2.0 | `LICENSE.txt`、`ThirdPartyNoticeText.txt` |

## 分发范围

当前按源码分发。网页客户端使用宿主提供的 React 和 React DOM。[DSH 适配器](src/adapters/deepseek-harness.ts) 使用的会话解码组件会随宿主插件构建。若另行提供编译包、归档 CLI 或预装环境，请核对每个产物实际包含的直接和传递依赖、图标及其他资源，随包保留适用的许可全文、版权声明和 NOTICE 文件。升级依赖后请重新核对这份清单。
