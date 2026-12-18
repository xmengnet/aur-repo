// Serve the xmengnet pacman mirror from an R2 bucket.
//
// Bucket layout (written by .github/workflows/publish.yml):
//   archlinux/x86_64/<repo>.db
//   archlinux/x86_64/<repo>.db.sig
//   archlinux/x86_64/<repo>.files
//   archlinux/x86_64/<repo>.files.sig
//   archlinux/x86_64/<repo>-keyring.asc
//   archlinux/x86_64/<pkg>-<ver>-x86_64.pkg.tar.zst
//   archlinux/x86_64/<pkg>-<ver>-x86_64.pkg.tar.zst.sig
//
// Routes:
//   /            package list (parsed from the database, cached for a minute)
//   /help        how to add the repository
//   /archlinux/  the repository itself
//
// Only versioned package files are cached at the edge: the database and its
// signature change on every publish, so they are always read from R2 (they
// are about 2 KB). Range requests bypass the cache so resumed downloads keep
// working.

const REPO = "xmengnet";
const ARCH = "x86_64";
const PREFIX = "/archlinux/";
const DB_KEY = `archlinux/${ARCH}/${REPO}.db`;
const IMMUTABLE = /\.pkg\.tar\.zst(\.sig)?$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed\n", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return page(request, ctx, "home", 60, () => renderHome(env, url));
    }
    if (url.pathname === "/help" || url.pathname === "/help/") {
      return page(request, ctx, "help", 3600, () => renderHelp(env, url));
    }
    if (url.pathname === "/archlinux" || url.pathname === "/archlinux/") {
      return Response.redirect(url.origin + "/", 302);
    }
    if (!url.pathname.startsWith(PREFIX)) {
      return notFound();
    }

    return object(request, env, ctx, url);
  },
};

// page caches rendered HTML for `ttl` seconds so a burst of visitors does not
// re-read the database for every request.
async function page(request, ctx, name, ttl, render) {
  const cache = caches.default;
  const key = new Request(`https://${request.headers.get("host")}/__page/${name}`, {
    method: "GET",
  });
  const hit = await cache.match(key);
  if (hit) return hit;

  const response = await render();
  const cached = new Response(response.body, {
    status: response.status,
    headers: {
      ...Object.fromEntries(response.headers),
      "cache-control": `public, max-age=${ttl}, stale-while-revalidate=300`,
    },
  });
  ctx.waitUntil(cache.put(key, cached.clone()));
  return cached;
}

async function object(request, env, ctx, url) {
  const key = decodeURIComponent(url.pathname.slice(1));
  const range = request.headers.get("range");
  // Cloudflare's edge adds "Range: bytes=0-" when it proxies to a Worker, so
  // that one counts as a full request: it may use the cache and is answered
  // with 200. Genuine partial ranges bypass the cache.
  const fullRequest = range === null || /^bytes=0-$/.test(range.trim());
  const cacheable = IMMUTABLE.test(key) && fullRequest;
  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: "GET" });

  if (cacheable) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const obj = await env.BUCKET.get(key, range ? { range: request.headers } : undefined);
  if (obj === null) {
    return notFound();
  }

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  if (obj.uploaded) {
    headers.set("last-modified", obj.uploaded.toUTCString());
  }

  // Cloudflare's edge adds "Range: bytes=0-" when it proxies to a Worker, so a
  // range that covers the whole object has to be answered as a normal 200:
  // otherwise every request is a 206 and nothing is cached.
  const partial = obj.range && !coversWholeObject(obj.range, obj.size);

  // pacman sends If-Modified-Since for the database; R2 bindings do not
  // answer conditional requests, so compare against the upload time here.
  if (!partial && obj.uploaded) {
    const since = Date.parse(request.headers.get("if-modified-since") ?? "");
    if (!Number.isNaN(since) && obj.uploaded.getTime() <= since) {
      return new Response(null, { status: 304, headers });
    }
  }

  if (partial) {
    const { offset, length } = resolveRange(obj.range, obj.size);
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    headers.set("cache-control", "no-store");
    return new Response(request.method === "HEAD" ? null : obj.body, {
      status: 206,
      headers,
    });
  }

  headers.set("content-length", String(obj.size));
  headers.set("cache-control", cacheable ? "public, max-age=31536000, immutable" : "no-store");

  const response = new Response(request.method === "HEAD" ? null : obj.body, {
    status: 200,
    headers,
  });

  if (cacheable && request.method === "GET") {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}

function coversWholeObject(range, size) {
  if (range.suffix !== undefined) return range.suffix >= size;
  const offset = range.offset ?? 0;
  const length = range.length ?? size - offset;
  return offset === 0 && length >= size;
}

// R2 reports a suffix range ("bytes=-500") as `suffix` instead of offset and
// length, so both shapes have to be turned into a byte window.
function resolveRange(range, size) {
  if (range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = range.offset ?? 0;
  return { offset, length: range.length ?? size - offset };
}

// ---- database

async function readPackages(env) {
  const obj = await env.BUCKET.get(DB_KEY);
  if (obj === null) return [];

  const tar = await new Response(
    obj.body.pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
  const packages = [];

  for (const entry of parseTar(tar)) {
    if (!entry.name.endsWith("/desc")) continue;
    const fields = parseDesc(new TextDecoder().decode(entry.data));
    const name = fields.NAME?.[0];
    const version = fields.VERSION?.[0];
    const filename = fields.FILENAME?.[0];
    if (!name || !version || !filename) continue;
    packages.push({
      name,
      version,
      desc: fields.DESC?.[0] ?? "",
      filename,
      size: Number(fields.CSIZE?.[0] ?? 0),
      built: Number(fields.BUILDDATE?.[0] ?? 0),
    });
  }

  packages.sort((a, b) => a.name.localeCompare(b.name));
  return packages;
}

function parseTar(buffer) {
  const bytes = new Uint8Array(buffer);
  const decoder = new TextDecoder();
  const entries = [];
  let offset = 0;

  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const name = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
    const rawSize = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim();
    const size = parseInt(rawSize, 8) || 0;
    const type = String.fromCharCode(header[156]);
    const start = offset + 512;

    if (type === "0" || type === "\0") {
      entries.push({ name, data: bytes.subarray(start, start + size) });
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function parseDesc(text) {
  const fields = {};
  let key = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("%") && line.endsWith("%")) {
      key = line.slice(1, -1);
      fields[key] = [];
    } else if (line === "") {
      key = null;
    } else if (key) {
      fields[key].push(line);
    }
  }
  return fields;
}

// ---- pages

async function renderHome(env, url) {
  let packages = [];
  let error = "";
  try {
    packages = await readPackages(env);
  } catch (err) {
    error = String(err);
  }

  const total = packages.reduce((sum, p) => sum + p.size, 0);
  const updated = packages.reduce((max, p) => Math.max(max, p.built), 0);

  const rows = packages
    .map((p) => {
      const href = `/${PREFIX.slice(1)}${ARCH}/${encodeURIComponent(p.filename)}`;
      return `<tr data-name="${escapeAttr(p.name.toLowerCase())}">
  <td><a href="${href}">${escapeHtml(p.name)}</a><div class="desc">${escapeHtml(p.desc)}</div></td>
  <td class="mono">${escapeHtml(p.version)}</td>
  <td class="num">${formatSize(p.size)}</td>
  <td class="num">${formatDate(p.built)}</td>
</tr>`;
    })
    .join("\n");

  const body = `
<section class="hero">
  <h1>${REPO} 软件仓库</h1>
  <p class="muted">Arch Linux 二进制包，构建后自动签名。共 ${packages.length} 个包，${formatSize(total)}${
    updated ? `，最后更新 ${formatDate(updated)}` : ""
  }。</p>
</section>

<section>
  <div class="toolbar">
    <h2>软件包列表</h2>
    <input id="q" type="search" placeholder="按 / 搜索" autocomplete="off" spellcheck="false">
  </div>
  ${
    error
      ? `<p class="error">读取数据库失败：${escapeHtml(error)}</p>`
      : `<div class="table-wrap"><table>
    <thead><tr><th>名称</th><th>版本</th><th class="num">大小</th><th class="num">更新时间</th></tr></thead>
    <tbody>
${rows || `<tr><td colspan="4" class="muted">仓库还是空的。</td></tr>`}
    </tbody>
  </table></div>`
  }
</section>

<section class="card">
  <h2>快速开始</h2>
  <p>把下面这段加到 <code>/etc/pacman.conf</code> 末尾，然后 <code>sudo pacman -Syu</code>。</p>
  ${codeBlock(
    "snippet",
    "pacman.conf",
    `[${REPO}]\nServer = ${url.origin}${PREFIX}$arch\nSigLevel = PackageRequired DatabaseRequired`,
  )}
  <p class="muted">公钥导入、常见问题见 <a href="/help">帮助</a>。</p>
</section>
`;

  return html("软件包列表", body, url);
}

async function renderHelp(env, url) {
  const origin = url.origin;
  const base = `${origin}${PREFIX}${ARCH}`;

  let keyring = null;
  try {
    const packages = await readPackages(env);
    keyring = packages.find((p) => p.name === `${REPO}-keyring`) ?? null;
  } catch {
    keyring = null;
  }

  const keyringStep = keyring
    ? codeBlock(
        "keyring",
        "shell",
        `curl -fLO ${base}/${keyring.filename}\nsudo pacman -U ./${keyring.filename}`,
      )
    : `<p class="muted">从 <a href="${base}/">软件包列表</a> 下载 <code>${REPO}-keyring</code> 包后
    <code>sudo pacman -U &lt;文件&gt;</code>。</p>`;

  const body = `
<section class="hero">
  <h1>使用帮助</h1>
  <p class="muted">把 ${REPO} 仓库加到 Arch Linux，并验证数据库与软件包的签名。</p>
</section>

<section class="card">
  <h2>1. 添加仓库</h2>
  <p>编辑 <code>/etc/pacman.conf</code>，在末尾加入：</p>
  ${codeBlock(
    "conf",
    "pacman.conf",
    `[${REPO}]\nServer = ${origin}${PREFIX}$arch\nSigLevel = PackageRequired DatabaseRequired`,
  )}
  <p class="muted">
    <code>$arch</code> 由 pacman 展开为 <code>${ARCH}</code>。数据库和每个软件包都用同一把密钥签名，
    所以是 <code>PackageRequired DatabaseRequired</code>。
  </p>
</section>

<section class="card">
  <h2>2. 导入公钥</h2>
  <p>二选一。</p>

  <h3>A. 手动导入</h3>
  ${codeBlock(
    "key",
    "shell",
    `curl -fsSL ${base}/${REPO}-keyring.asc -o /tmp/${REPO}-keyring.asc
sudo pacman-key --add /tmp/${REPO}-keyring.asc
sudo pacman-key --lsign-key "$(gpg --show-keys --with-colons /tmp/${REPO}-keyring.asc | awk -F: '/^fpr:/{print $10; exit}')"`,
  )}

  <h3>B. 安装 keyring 包</h3>
  <p>本地文件默认 <code>LocalFileSigLevel = Optional</code>，不需要先信任仓库：</p>
  ${keyringStep}
  <p class="muted">包安装时会执行 <code>pacman-key --populate ${REPO}</code>，之后换密钥走包升级。</p>
</section>

<section class="card">
  <h2>3. 更新系统</h2>
  ${codeBlock("update", "shell", "sudo pacman -Syu")}
  <p class="muted">安装单个包：<code>sudo pacman -S &lt;包名&gt;</code>。</p>
</section>

<section class="card">
  <h2>常见问题</h2>
  <dl>
    <dt>第一次 <code>pacman -Sy</code> 提示密钥未知</dt>
    <dd>密钥还没导入。先做第 2 步；本仓库的密钥没有发布到 keyserver，回答 Y 去 keyserver 取会失败。</dd>

    <dt><code>paru -U &lt;包 URL&gt;</code> 报 <code>.sig</code> 404</dt>
    <dd>用 <code>pacman -Syu</code> 安装，不要用 <code>-U</code> 装仓库里的包。</dd>

    <dt>镜像还没同步到新版本</dt>
    <dd>本仓库同时发布到 GitHub Release，pacman 会在镜像 404 时自动回退。</dd>

    <dt>想确认签名</dt>
    <dd><code>pacman-key --list-keys</code> 能看到仓库密钥，<code>pacman -Qkk</code> 校验已安装文件。</dd>
  </dl>
</section>
`;

  return html("使用帮助", body, url);
}

function codeBlock(id, label, text) {
  return `<div class="code">
  <div class="code-head"><span>${escapeHtml(label)}</span><button data-copy="${id}">复制</button></div>
  <pre id="${id}">${escapeHtml(text)}</pre>
</div>`;
}

function html(title, body, url) {
  return new Response(
    `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · ${REPO}</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1793d1"/><path d="M8 21l8-13 8 13z" fill="#fff"/></svg>`,
    )}">
<style>${CSS}</style>
</head>
<body>
<header>
  <a class="brand" href="/">
    <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#1793d1"/><path d="M8 21l8-13 8 13z" fill="#fff"/></svg>
    <span>${REPO}</span>
  </a>
  <nav>
    <a href="/">软件包</a>
    <a href="/help">帮助</a>
  </nav>
</header>
<main>
${body}
</main>
<footer>
  <span>${escapeHtml(url.host)}</span>
  <span>·</span>
  <a href="https://github.com/${REPO}/aur-repo">源码与构建</a>
</footer>
<script>${JS}</script>
</body>
</html>
`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "referrer-policy": "same-origin",
      },
    },
  );
}

function notFound() {
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>404 · ${REPO}</title>
<style>${CSS}</style>
<body><main><section class="hero"><h1>404</h1>
<p class="muted">没有这个文件。<a href="/">回到软件包列表</a>。</p></section></main></body></html>`,
    { status: 404, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

// ---- format

function formatSize(bytes) {
  if (!bytes) return "—";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatDate(seconds) {
  if (!seconds) return "—";
  return new Date(seconds * 1000).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, "&#39;");
}

// ---- assets

const CSS = `
:root {
  --bg: #ffffff;
  --fg: #1f2328;
  --muted: #656d76;
  --line: #d8dee4;
  --card: #f6f8fa;
  --accent: #0969da;
  --code-bg: #f6f8fa;
  --code-fg: #1f2328;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --fg: #e6edf3;
    --muted: #8b949e;
    --line: #30363d;
    --card: #161b22;
    --accent: #58a6ff;
    --code-bg: #161b22;
    --code-fg: #e6edf3;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans CJK SC",
    "PingFang SC", "Microsoft YaHei", sans-serif;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
header {
  display: flex; align-items: center; justify-content: space-between;
  gap: 1rem; max-width: 60rem; margin: 0 auto; padding: 1.25rem 1.25rem 0.75rem;
}
.brand { display: flex; align-items: center; gap: 0.6rem; color: var(--fg); font-weight: 600; font-size: 1.05rem; }
.brand svg { width: 26px; height: 26px; }
nav { display: flex; gap: 1.25rem; font-size: 0.95rem; }
main { max-width: 60rem; margin: 0 auto; padding: 0.5rem 1.25rem 3rem; }
footer {
  max-width: 60rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem;
  color: var(--muted); font-size: 0.85rem; display: flex; gap: 0.5rem; flex-wrap: wrap;
}
h1 { font-size: 1.9rem; margin: 0.5rem 0 0.4rem; letter-spacing: -0.01em; }
h2 { font-size: 1.2rem; margin: 0 0 0.75rem; }
h3 { font-size: 1rem; margin: 1.25rem 0 0.5rem; }
p { margin: 0.5rem 0; }
.muted { color: var(--muted); }
.error { color: #cf222e; }
.hero { padding: 1rem 0 1.5rem; }
.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: 0.75rem; }
.toolbar h2 { margin: 0; }
input[type="search"] {
  width: 16rem; max-width: 45vw; padding: 0.45rem 0.7rem;
  border: 1px solid var(--line); border-radius: 6px;
  background: var(--bg); color: var(--fg); font: inherit;
}
input[type="search"]:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.95rem; }
td:nth-child(2) { white-space: nowrap; }
th, td { text-align: left; padding: 0.6rem 0.5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; color: var(--muted); font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.03em; }
tbody tr:hover { background: var(--card); }
td.num, th.num { text-align: right; white-space: nowrap; }
.mono { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace; font-size: 0.9em; }
.desc { color: var(--muted); font-size: 0.85rem; margin-top: 0.15rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 1.25rem 1.35rem; margin: 1.5rem 0; }
.card h2 { margin-top: 0; }
.code { margin: 0.75rem 0; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.code-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 0.3rem 0.5rem 0.3rem 0.9rem;
  background: var(--card); border-bottom: 1px solid var(--line);
  font-size: 0.78rem; color: var(--muted);
}
.code-head button {
  padding: 0.15rem 0.5rem; font-size: 0.75rem; cursor: pointer;
  color: var(--muted); background: var(--bg);
  border: 1px solid var(--line); border-radius: 6px;
}
.code-head button:hover { color: var(--fg); }
.code pre { border: 0; border-radius: 0; }
pre {
  margin: 0; padding: 0.9rem 1rem; overflow-x: auto;
  background: var(--code-bg); color: var(--code-fg);
  border: 1px solid var(--line); border-radius: 8px;
  font: 0.875rem/1.55 ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
}
code {
  padding: 0.1rem 0.35rem; border-radius: 4px;
  background: var(--card); border: 1px solid var(--line);
  font: 0.875em ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
}
pre code { border: 0; background: none; padding: 0; }
dl { margin: 0; }
dt { font-weight: 600; margin-top: 1rem; }
dd { margin: 0.25rem 0 0; color: var(--muted); }
@media (max-width: 640px) {
  h1 { font-size: 1.5rem; }
  .toolbar { flex-direction: column; align-items: stretch; }
  input[type="search"] { width: 100%; max-width: none; }
  th:nth-child(3), td:nth-child(3) { display: none; }
}
`;

const JS = `
const q = document.getElementById("q");
if (q) {
  const rows = Array.from(document.querySelectorAll("tbody tr[data-name]"));
  q.addEventListener("input", () => {
    const v = q.value.trim().toLowerCase();
    for (const row of rows) row.hidden = v !== "" && !row.dataset.name.includes(v);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== q) {
      e.preventDefault();
      q.focus();
    }
  });
}
for (const btn of document.querySelectorAll("[data-copy]")) {
  btn.addEventListener("click", async () => {
    const text = document.getElementById(btn.dataset.copy).textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = "已复制";
    } catch {
      btn.textContent = "复制失败";
    }
    setTimeout(() => (btn.textContent = "复制"), 1500);
  });
}
`;
