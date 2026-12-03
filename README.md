# 字幕文摘

输入带字幕的 YouTube 视频链接，将字幕整理成中文文章。正文生成时逐段显示，每个章节都可展开查看 Who、What、When、Where、Why、How 六项总结。

## 本地运行

需要 Node.js 22 或更新版本。

```sh
npm ci
npm run dev
```

打开 Wrangler 输出的地址。点击「预览文章」可以查看内置文章、流式展示和 5W1H。要实时生成，请复制 [.dev.vars.example](.dev.vars.example) 为 `.dev.vars`，填入 [Google AI Studio 的 Gemini API 密钥](https://aistudio.google.com/api-keys)，然后重启 Wrangler。可选的 `SUPADATA_API_KEY` 用于 YouTube 直连取字幕失败时的回退路径。模型通过 [wrangler.jsonc](wrangler.jsonc) 中的 `GEMINI_MODEL` 配置，默认为 `gemini-3.1-flash-lite`。

## Cloudflare Workers 部署

```sh
npx wrangler login
npm run deploy
npx wrangler secret put GEMINI_API_KEY
```

首次部署会创建 SQLite Durable Object 绑定。使用 Supadata 时再执行 `npx wrangler secret put SUPADATA_API_KEY`。以 Wrangler 输出的 `workers.dev` 地址作为公开访问地址。没有 Cloudflare 登录时，可用 `npm run deploy -- --temporary` 部署短期预览，通过 Wrangler 返回的认领链接保留部署。临时预览也可以在未配置密钥时演示内置文章与总结。

## Webshare 原字幕回退

使用 Webshare 的 Rotating Proxy Endpoint。部署后运行 `npx wrangler secret put WEBSHARE_PROXY_URL`，在提示中输入 Webshare 给出的 HTTP 代理 URL，例如 `http://USERNAME-rotate:PASSWORD@p.webshare.io:80/`。本地调试可把该值填入 `.dev.vars`。

直连收到 YouTube 真人验证、验证页跳转、HTTP 429，或 YouTube 已列出字幕轨但下载时返回空内容时，Worker 会通过 Webshare 重试一次。Worker 连接到 Webshare 后建立 HTTPS 隧道，仅用于读取 YouTube 视频页和原字幕轨。页面在取到字幕时显示「原字幕（Webshare）」。如果代理出口也取不到原字幕，应用继续使用后续来源。

## 实现

- **字幕来源**。Worker 解析 YouTube 视频 ID，只请求固定的 YouTube 域名。它从视频页的播放器数据读取字幕轨道，优先使用人工字幕，再优先中文、英文。JSON3 轨道会合并字幕片段并清除空行与相邻重复行。直连失败时，配置了 Supadata 则先尝试读取原字幕。题目示例视频可使用内置整理稿。其他公开视频还可交给 Gemini 转录口语，页面会标注「Gemini 语音转录」。这一步使用现有 Gemini 密钥，受公开视频支持范围、模型和用量限制。
- **文章流式生成**。Worker 用 Gemini 的 `streamGenerateContent` 读取 SSE，将正文增量转换为 NDJSON 发给浏览器。浏览器逐帧更新标题、目录和 Markdown 正文，使用允许列表净化后的 HTML 渲染。网络中断时保留已经展示的正文，生成完成后开放章节总结。
- **生成要求**。用户可指定任务重心、文体、受众及限制，例如「面向儿童，逐节提供中英双语」。默认以简体中文输出，中英双语共用一套章节。要求与字幕分别放进模型的输入数据，系统指令约束章节结构和事实来源。表单上限为 1000 字符。
- **章节 5W1H**。生成成功后，Worker 用随机生成编号将完整字幕、文章和来源写入 SQLite Durable Object，保留 24 小时。前端请求 `POST /api/runs/{runId}/sections/{sectionId}/summary`，无需请求体。服务端用同一套章节解析规则定位正文，结合整篇文章和完整字幕生成六字段 JSON，按章节校验和缓存。相同章节并发请求共享一次生成。
- **工程取舍**。单个 Worker 托管静态页面和 API，使用原生 HTTP 流减少中间依赖。公开接口有长度和按 IP 的频率限制，密钥存放在 Worker secrets。字幕超出 35 万字符时提示选择较短视频，以保留章节总结所需的完整上下文。

## 验证

```sh
npm run check
npm test
npm run deploy -- --dry-run
```

测试覆盖视频链接、字幕清洗和回退、跨分块的文本流、文章章节解析及 Gemini 六字段响应。可在页面点「预览文章」，等文章完成后展开任意章节的 5W1H，验证前端、Worker 和服务端上下文存储。
