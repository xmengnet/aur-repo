# R2 镜像

用 Cloudflare R2 存包、Worker 对外提供 `pacman` 源。R2 出站流量免费，Worker 负责
边缘缓存、Range 透传和路径限制。

## 为什么需要 Worker

R2 桶本身可以绑定自定义域名直接对外，但社区反馈自定义域名的边缘缓存不稳定
（Cache Rules 常常不生效）。Worker 里用 `caches.default` 是可控的做法，同时还能：

- 只缓存带版本号的包（`*.pkg.tar.zst` 及其 `.sig`），数据库和签名永远回源，
  避免 `pacman -Sy` 拿到旧数据库；
- 透传 `Range`，断点续传正常；
- 把访问限制在 `/archlinux/` 下，并给根路径一个说明页。

## 一次性配置

1. **建桶**：Cloudflare 控制台 → R2 → Create bucket，名字例如 `xmengnet-mirror`。
   不需要开启 Public access，Worker 通过 binding 访问。

2. **建 API Token**（只给 CI 上传用，Worker 不需要）：
   R2 → Manage R2 API Tokens → Create API token → 权限 *Object Read & Write*，
   限定到上面那个桶。记下 Access Key ID、Secret Access Key 和 Account ID。

3. **改 `wrangler.toml`**：把 `bucket_name` 和 `pattern` 换成你的桶和域名。
   域名必须已经托管在同一个 Cloudflare 账号下。

4. **部署 Worker**：

   ```bash
   cd mirror
   npx wrangler deploy
   ```

   或者在 GitHub 仓库里加 `CLOUDFLARE_API_TOKEN`（权限 *Workers Scripts: Edit*）
   和 `CLOUDFLARE_ACCOUNT_ID` 两个 secret，之后改 `mirror/**` 会自动部署。

5. **给仓库加 secrets**（上传用）：

   | Secret | 值 |
   | --- | --- |
   | `R2_ACCOUNT_ID` | 账号 ID |
   | `R2_ACCESS_KEY_ID` | API token 的 Access Key ID |
   | `R2_SECRET_ACCESS_KEY` | API token 的 Secret Access Key |
   | `R2_BUCKET` | 桶名，例如 `xmengnet-mirror` |

   没配置这些 secret 时 `publish` 会跳过上传，GitHub Release 照常工作。

6. **首次填充**：跑一次 `publish`（`gh workflow run publish.yml -R xmengnet/aur-repo -f run_id=<build run id>`），
   或者等下一次构建。

## 客户端

```ini
[xmengnet]
Server = https://mirror.liyp.cc/archlinux/$arch
Server = https://github.com/xmengnet/aur-repo/releases/download/repo
SigLevel = PackageRequired DatabaseRequired
```

第二行是 GitHub Release 兜底：镜像还没同步到新包时 pacman 会自动回退。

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
