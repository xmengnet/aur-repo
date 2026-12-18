# R2 镜像

用 Cloudflare R2 存包、Worker 对外提供 `pacman` 源。R2 出站流量免费，Worker 负责
边缘缓存、Range 透传和路径限制。

仓库里不保存任何账号、桶名或域名：`wrangler.toml` 被 `.gitignore` 排除，CI 用
secret 和 variable 现场生成。

## 为什么需要 Worker

R2 桶本身可以绑定自定义域名直接对外，但社区反馈自定义域名的边缘缓存不稳定
（Cache Rules 常常不生效）。Worker 里用 `caches.default` 是可控的做法，同时还能：

- 只缓存带版本号的包（`*.pkg.tar.zst` 及其 `.sig`），数据库和签名永远回源，
  避免 `pacman -Sy` 拿到旧数据库；
- 透传 `Range`，断点续传正常；
- 按 `If-Modified-Since` 回 304，`pacman -Sy` 不必每次重下数据库；
- 把访问限制在 `/archlinux/` 下，并给根路径一个说明页。

## 一次性配置

1. **建桶**：Cloudflare 控制台 → R2 → Create bucket。
   不需要开启 Public access，Worker 通过 binding 访问。

2. **建 R2 API Token**（只给 CI 上传用，Worker 不需要）：
   R2 → Manage R2 API Tokens → Create API token → 权限 *Object Read & Write*，
   限定到上面那个桶。记下 Access Key ID、Secret Access Key 和 Account ID。

3. **给仓库加 secrets**（上传用）：

   | Secret | 值 |
   | --- | --- |
   | `R2_ACCOUNT_ID` | 账号 ID |
   | `R2_ACCESS_KEY_ID` | API token 的 Access Key ID |
   | `R2_SECRET_ACCESS_KEY` | API token 的 Secret Access Key |
   | `R2_BUCKET` | 桶名 |

   没配置这些 secret 时 `publish` 会跳过上传，GitHub Release 照常工作。

4. **部署 Worker**，二选一：

   **本地**：复制模板并填自己的值（`wrangler.toml` 不会入库）：

   ```bash
   cd mirror
   cp wrangler.toml.example wrangler.toml
   $EDITOR wrangler.toml        # 填 bucket_name 和 pattern
   npx wrangler login
   npx wrangler deploy
   ```

   **CI**：加三个 secret，之后改 `mirror/**` 会自动部署：

   ```bash
   gh secret set CLOUDFLARE_API_TOKEN -R <owner>/<repo>   # 权限 Workers Scripts: Edit
   gh secret set CLOUDFLARE_ACCOUNT_ID -R <owner>/<repo>
   gh secret set MIRROR_DOMAIN -R <owner>/<repo> --body mirror.example.com
   # 可选：gh variable set MIRROR_WORKER_NAME -R <owner>/<repo> --body my-mirror
   ```

   域名用 secret 而不是 variable，GitHub 会把日志里的域名打码；`wrangler deploy`
   的输出会打印路由，用 variable 就等于公开了。域名必须已经托管在同一个
   Cloudflare 账号下。

5. **首次填充**：跑一次 `mirror-backfill`（把 Release 里已有的包全部同步到 R2），
   之后每次 `publish` 会自动增量同步。

## 客户端

```ini
[xmengnet]
Server = https://mirror.example.com/archlinux/$arch
Server = https://github.com/<owner>/<repo>/releases/download/repo
SigLevel = PackageRequired DatabaseRequired
```

第一行换成你自己的镜像域名；第二行是 GitHub Release 兜底，镜像还没同步到新包时
pacman 会自动回退。

## 配额

| 项目 | 免费额度 | 说明 |
| --- | --- | --- |
| R2 存储 | 10 GB/月 | 每个包约 15–55 MB，`publish` 会删掉数据库里没有的旧版本 |
| R2 Class A（写） | 100 万/月 | 每次发布几十次 |
| R2 Class B（读） | 1000 万/月 | 缓存命中不产生 R2 读 |
| R2 出站 | 免费 | 不限量 |
| Workers 请求 | 10 万/天、1000/分钟 | 每次 `pacman -Sy` 2 次，每个包 1 次 |
| Workers 响应体 | 无硬限制 | CDN 缓存单文件上限 512 MB |

包体积超过 512 MB 时缓存会失效（仍可正常下载，只是每次回源）。流量变大后可以
升级 Workers Paid（$5/月，1000 万请求/月）。
