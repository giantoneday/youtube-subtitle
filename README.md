# 字幕文摘

输入带字幕的 YouTube 视频链接，即可边生成边阅读正文、查看目录和进度。已保存的章节可展开查看 5W1H，完整字幕与正文可分别下载。
## 作者
hustzjl(章谨麟)
## 项目链接

- **GitHub 仓库** [giantoneday/youtube-subtitle](https://github.com/giantoneday/youtube-subtitle)
- **线上体验** [youtube-subtitle.foamy-cylinder.workers.dev](https://youtube-subtitle.foamy-cylinder.workers.dev/)

## 实现摘要

- **获取和处理字幕**。Worker 解析视频 ID，直连读取 YouTube 字幕轨，优先人工字幕，清理空行和相邻重复内容，保留时间戳。直连失败后尝试 Supadata 的 `native` 原字幕。遇到验证、限流或空字幕轨且前面仍未取到字幕时，可通过 Webshare 重试。自动获取失败时，可导入带相同视频 ID 的字幕 TXT。
- **调用 Gemini 并流式展示**。线上优先使用 DeepSeek，Gemini 用作回退，也可将 `MODEL_PROVIDER` 改为 `gemini` 来优先使用 Gemini。Gemini 的 `streamGenerateContent` 返回 SSE，Worker 将解析出的正文和进度转为 NDJSON 推送到浏览器。单段文章随章节生成更新，长视频按字幕顺序发布通过校验的分段。页面显示实际参与生成的模型。
- **应用用户的生成要求**。默认生成简体中文对话稿。用户可指定受众、语言、文风和重点，例如「面向儿童，逐节提供中英双语」。长视频各段沿用同一份生成要求，章节引用对应本次取得的字幕。
- **生成章节级 5W1H**。正文和字幕保存到 Cloudflare 的 SQLite Durable Object。长视频逐段保存，章节保存后即可点击 5W1H。服务端结合原字幕和指定章节生成六项总结，再按章节缓存。结果自首次保存起保留 24 小时。
- **工程取舍**。一个 Cloudflare Worker 托管网页和 API，长视频的各段在独立的 Durable Object 调用中生成和校验，限制并发并单独重试失败段。连接中断时，已保存章节仍可查看 5W1H 或下载。正文附可回查的时间戳引文，并支持下载 Markdown 正文和 TXT 全文字幕。

## 本地运行

需要 Node.js 22 或更新版本。

```sh
npm ci
npm run dev
```

打开 Wrangler 输出的地址。点击「预览文章」可以查看内置文章、流式展示和 5W1H。要实时生成，请复制 [.dev.vars.example](.dev.vars.example) 为 `.dev.vars`，配置 `DEEPSEEK_API_KEY` 或 `GEMINI_API_KEY`，然后重启 Wrangler。可选的 `SUPADATA_API_KEY` 用于 YouTube 直连取字幕失败时的回退路径。模型通过 [wrangler.jsonc](wrangler.jsonc) 配置。

## Cloudflare Workers 部署

```sh
npx wrangler login
npm run deploy
npx wrangler secret put GEMINI_API_KEY
```

首次部署会创建 SQLite Durable Object 绑定。使用 Supadata 时再执行 `npx wrangler secret put SUPADATA_API_KEY`。以 Wrangler 输出的 `workers.dev` 地址作为公开访问地址。没有 Cloudflare 登录时，可用 `npm run deploy -- --temporary` 部署短期预览，通过 Wrangler 返回的认领链接保留部署。临时预览也可以在未配置密钥时演示内置文章与总结。

## 配置 DeepSeek 和模型优先级

在 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) 创建 API Key。部署到 Cloudflare Workers 时，将密钥保存为 Worker Secret。

```sh
npx wrangler secret put DEEPSEEK_API_KEY
```

本地调试时，在 `.dev.vars` 中设置同名变量。默认模型为 `deepseek-flash`，可通过 `DEEPSEEK_MODEL` 覆盖。本地写入 `.dev.vars`，线上设置在 `wrangler.jsonc` 的 `vars` 中。

当前设置为 `MODEL_PROVIDER=deepseek`，生成正文和章节 5W1H 时优先使用 DeepSeek。DeepSeek 请求失败时切换到 Gemini。对于已经显示正文的单段文章，流中断时会保留已显示的内容并提示失败。长视频在分段校验通过后才发送正文，失败的分段可交给 Gemini 重试。

在 `wrangler.jsonc` 中将 `MODEL_PROVIDER` 改为 `gemini` 后重新部署，即可恢复 Gemini 优先。两家密钥都存在时，Gemini 首次与一次重试都在输出前遇到临时故障，才会调用 DeepSeek。只配置一家密钥时，直接使用该模型。

## Webshare 原字幕回退

使用 Webshare 的 Rotating Proxy Endpoint。部署后运行 `npx wrangler secret put WEBSHARE_PROXY_URL`，在提示中输入 Webshare 给出的 HTTP 代理 URL，例如 `http://USERNAME-rotate:PASSWORD@p.webshare.io:80/`。本地调试可把该值填入 `.dev.vars`。

直连收到 YouTube 真人验证、验证页跳转、HTTP 429，或 YouTube 已列出字幕轨但下载时返回空内容时，Worker 会先尝试已配置的 Supadata。仍取不到原字幕时，通过 Webshare 重试一次。Worker 连接到 Webshare 后建立 HTTPS 隧道，仅用于读取 YouTube 视频页和原字幕轨。页面在取到字幕时显示「原字幕（Webshare）」。

## 导入原字幕

自动读取失败后，可以在 YouTube 视频页打开「显示转录内容」，用支持导出 YouTube 转录的浏览器工具保留视频 ID、语言和时间戳。点击应用里的「导入 YouTube 原字幕」，选择导出的 TXT，再点击「生成文章」。Worker 会拒绝视频 ID 不同或没有有效字幕行的文件。页面会明确标注导入来源。

TXT 格式示例

```text
YouTube transcript
Video ID: AAAAAAAAAAA
Language: en
Captions: auto-generated

[0:05] Example caption.
```

自动抓取只接受 YouTube 原字幕或 Supadata 的 `native` 结果。Supadata 的字幕按时间戳分行，用于生成可回查的章节引文。自动来源都取不到时，返回 `CAPTIONS_UNAVAILABLE` 并打开导入选项。题目示例文章可单独预览。

## 整体架构

网页和 API 由同一个 Cloudflare Worker 部署提供。Worker API 编排字幕获取和流式响应。长视频的每段模型调用和正文解析在独立的 Durable Object 调用中执行。每次生成另外使用一个 SQLite Durable Object 保存已完成的正文、字幕和章节总结。

```mermaid
flowchart LR
    Browser["浏览器<br/>表单、目录、正文、5W1H"]

    subgraph CF["Cloudflare Workers 部署"]
        Assets["静态资源<br/>HTML、CSS、客户端 JS"]
        API["Worker API<br/>请求校验、限流、流式编排"]
        Captions["字幕获取<br/>解析、清洗、回退"]
        Run["ArticleRun Durable Object<br/>SQLite 上下文与章节缓存"]
    end

    subgraph Outside["外部服务"]
        YouTube["YouTube 视频页与字幕"]
        Webshare["Webshare 代理"]
        Supadata["Supadata 原字幕 API"]
        Gemini["DeepSeek / Gemini API"]
    end

    Assets -->|页面和脚本| Browser
    Browser -->|POST 请求| API
    API -->|NDJSON 正文或 JSON 总结| Browser
    API --> Captions
    Captions -->|直连| YouTube
    Captions -.->|特定失败时重试| Webshare
    Webshare -->|HTTPS 隧道| YouTube
    Captions -.->|可选原字幕回退| Supadata
    API -->|生成正文| Gemini
    API -->|保存生成结果或读取章节总结| Run
    Run -->|缓存未命中时生成 5W1H| Gemini
```

| 模块 | 主要职责 |
| --- | --- |
| [页面](public/index.html)和[客户端](src/client/main.ts) | 提交表单，读取增量并更新页面，按需打开章节总结 |
| [Worker 入口](src/worker.ts) | 路由、输入校验、按 IP 限流、将模型增量转成 NDJSON |
| [字幕模块](src/server/subtitles.ts)和 [Webshare](src/server/webshare.ts) | 选字幕轨、清洗 JSON3、执行代理与其他来源回退 |
| [模型客户端](src/server/gemini.ts) | 调用 DeepSeek 或 Gemini 生成结构化章节，校验引文并生成章节总结 |
| [ArticleRun](src/server/run.ts)和[共享解析](src/shared.ts) | 以 `runId` 保存一次生成的上下文，使用统一的章节编号并缓存总结 |

## 点击「生成文章」后的流程

按钮的 `type="submit"` 触发它所在表单的 `submit` 事件。客户端用 `preventDefault()` 阻止浏览器跳转，再调用 `generate(false)`，校验链接、进入生成状态，并把 `url` 和可选的 `instructions` 作为 JSON 发送到 `POST /api/articles`。

```mermaid
sequenceDiagram
    actor User as 用户
    participant UI as 浏览器
    participant API as Worker API
    participant CC as 字幕模块
    participant AI as DeepSeek / Gemini
    participant Run as ArticleRun

    User->>UI: 点击「生成文章」
    UI->>UI: 表单 submit，校验链接
    UI->>API: POST /api/articles，发送链接、生成要求和可选字幕文件
    API->>API: 校验请求、确认密钥、检查限流
    API-->>UI: 打开 NDJSON 流，发送 status
    API->>CC: 按视频 ID 获取原字幕或校验导入文件
    CC-->>API: 字幕文本与来源
    API-->>UI: 发送 source 和 status
    API->>AI: streamGenerateContent，提交字幕与生成要求
    loop 每批正文增量
        AI-->>API: SSE JSON 增量
        API-->>UI: 校验完整字段或章节后发送 NDJSON text
        UI->>UI: 累加 Markdown，按帧更新文章与目录
    end
    API->>API: 校验完整文章的标题与章节
    API->>Run: 用 runId 保存来源、字幕和全文
    Run-->>API: 保存成功
    API-->>UI: done，携带 runId 和章节数
    UI->>UI: 启用章节的 5W1H 按钮

    User->>UI: 首次打开某章节的 5W1H
    UI->>API: POST /api/runs/{runId}/sections/{sectionId}/summary
    Note over UI,API: 两个编号在 URL 中，请求无正文
    API->>Run: 按 runId 定位记录，按 sectionId 读取总结
    alt 命中已有总结
        Run-->>API: 返回缓存的六项总结
    else 首次生成该章节的总结
        Run->>AI: 提交完整字幕、全文和当前章节
        AI-->>Run: 返回 5W1H 结构化 JSON
        Run->>Run: 校验并缓存六个字段
        Run-->>API: 返回六项总结
    end
    API-->>UI: JSON 总结
    UI-->>User: 展开显示六项结果
```

生成过程中，`status` 更新进度，`source` 标注字幕来源，`text` 携带正文片段。请求校验失败时，Worker 返回 HTTP 错误响应。流已打开后发生失败时，Worker 发送 `error` 事件，页面保留已渲染的正文。主动停止生成也会保留已经显示的部分。生成成功的记录保留 24 小时。

拿到原字幕后，`captions` 事件会先把完整字幕发到页面。结果区可滚动查看，或点击「下载字幕 TXT」保存本次使用的字幕。TXT 保留视频 ID、可用的语言和时间戳。文章生成中断时仍可使用已收到的字幕。

文章生成完成后，「下载全部章节」将全文保存为一个 Markdown 文件，包含标题、正文、字幕引文和已生成的章节 5W1H。

「预览文章」复用同一个 API 和流式渲染，发送 `{ "preview": true }`，使用内置正文及总结。

## 字幕获取与回退

```mermaid
flowchart TD
    Start["解析 YouTube 视频 ID"] --> Direct["直连视频页，读取字幕轨与 JSON3"]
    Direct --> HasDirect{"取得字幕？"}
    HasDirect -->|是| Ready["返回清洗后的文本与来源"]
    HasDirect -->|否| SupaOK{"已配置 Supadata？"}
    SupaOK -->|是| Supa["尝试 Supadata 原字幕"]
    Supa --> HasSupa{"取得字幕？"}
    HasSupa -->|是| Ready
    HasSupa -->|否| ProxyOK{"已配置 Webshare 且遇到验证、限流或字幕轨为空？"}
    SupaOK -->|否| ProxyOK
    ProxyOK -->|是| Proxy["通过 Webshare 重试一次原字幕"]
    Proxy --> HasProxy{"取得字幕？"}
    HasProxy -->|是| Ready
    HasProxy -->|否| Error["提示导入该视频的原字幕 TXT"]
    ProxyOK -->|否| Error
```

## 实现

- **字幕清洗**。Worker 从 YouTube 播放器数据读取同一视频的字幕轨，优先人工字幕，再优先中文、英文。JSON3 轨道会合并字幕片段并清除空行与相邻重复行。
- **文章流式生成**。DeepSeek 使用 Chat Completions 的流式模式，Gemini 使用 `streamGenerateContent`。Worker 校验结构化响应和字幕引用，并以 NDJSON 发送正文、实际使用的模型和已完成分段数。浏览器逐帧更新正文、目录和进度。生成中断时，已保存的章节仍可查看 5W1H。
- **长视频生成**。跨度达到 20 分钟或达到 4 万字符的字幕分段整理，字幕中的密集提问可进一步分段。受众、输出语言和文风要求随每段传给模型，明确要求缩小主题范围或限制篇幅时按整篇生成。每批最多并行两段。使用 Gemini 优先且配置 DeepSeek 时，Gemini 遇到临时故障先退避重试一次，仍失败则切换至 DeepSeek。仅配置 Gemini 时，主模型连续两次遇到临时故障后可切换到 `GEMINI_FALLBACK_MODEL`（默认 `gemini-3.1-flash-lite`）。备用模型仍因临时故障失败时，退避后再尝试主模型一次。每段首尾章节须引用对应字幕区域，校验失败时仅重试受影响的分段。仍然失败时，页面保留已完成内容并提示中断。文章目录列出全部大章并支持独立滚动。
- **生成要求**。留空时按笔试题示例输出简体中文对话稿，依次呈现主题章节、小标题和带加粗发言人标签的对话，章节标题旁可展开 5W1H。用户也可指定任务重心、文体、受众及限制，例如「面向儿童，逐节提供中英双语」。要求与字幕分别放进模型的输入数据，系统指令约束章节结构和事实来源。表单上限为 1000 字符。
- **章节 5W1H**。Worker 用随机生成编号将完整字幕、已完成的正文和来源写入 SQLite Durable Object，从首次保存起保留 24 小时。前端请求 `POST /api/runs/{runId}/sections/{sectionId}/summary`，无需请求体。服务端定位已保存的章节，结合正文和完整字幕生成六字段 JSON，按章节校验和缓存。相同章节并发请求共享一次生成。
- **工程取舍**。单个 Worker 托管静态页面和 API，使用原生 HTTP 流减少中间依赖。公开接口有长度和按 IP 的频率限制，密钥存放在 Worker secrets。字幕超出 35 万字符时提示选择较短视频，以保留章节总结所需的完整上下文。

## 验证

```sh
npm run check
npm test
npm run deploy -- --dry-run
```

测试覆盖视频链接、字幕回退、导入 ID 不匹配、字幕缺失、无效引文、跨分块文本流和 Gemini 六字段响应。在线上验证真实生成时，应同时检查字幕来源、`done` 事件、每节原字幕片段和 5W1H。Worker 日志记录请求 ID、阶段、来源和耗时，可用响应头 `X-Request-ID` 关联。

使用已导出的真实字幕文件做线上验收时，可以运行以下命令。脚本会实际调用配置的模型，并校验导入来源、双语章节、字幕引用、5W1H 缓存和输入错误。

```sh
npm run test:live -- https://your-worker.workers.dev video1.txt video2.txt video3.txt
```

配置 `SUPADATA_API_KEY` 后，用以下命令验收只提交 YouTube 链接的流程。导出的 TXT 仅供脚本在本地按时间戳比对各章节引用。两份字幕在相近时间内的少量措辞差异计入 `quoteVariants`。脚本要求实际字幕来源为 Supadata，并检查语言、双语文章和 5W1H。

```sh
npm run test:live -- https://your-worker.workers.dev --supadata video1.txt video2.txt video3.txt
```

## 日志与抓包

项目诊断文件统一放在根目录的 `log/`。浏览器导出的 HAR、页面快照和手工排查日志也保存到这里。Git 会忽略这个目录。

`npm run dev` 和 `npm run deploy` 将 Wrangler 日志写入 `log/`。`npm run test:live` 同时在终端显示结果并保存一份运行日志。

排查线上请求时，先在项目目录运行以下命令，再在网页上复现问题。命令运行期间收到的 Worker 日志同时显示在终端并写入 `log/`。用浏览器响应里的 `X-Request-ID` 查找对应请求。

```sh
npm run logs:worker
```

## 运行截图

![运行截图 1](./运行截图1.png)

![运行截图 2](./运行截图2.png)
