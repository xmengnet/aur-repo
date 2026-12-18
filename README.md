# aur-repo

用 GitHub Actions 构建 AUR 包，并把构建产物发布成一个自建 pacman 二进制源。

- PKGBUILD 写在本仓库 `packages/<pkgname>/`（从 [AUR](https://aur.archlinux.org/) 同步）
- 推送后在工作流里用 `makepkg` 在 `archlinux:base-devel` 容器中构建
- 构建全部通过后，`repo-add` 更新数据库，连同 `.pkg.tar.zst` 一起上传到固定 tag 的 GitHub Release `repo`
- 配置了 R2 时，同一份产物还会同步到 Cloudflare R2，由 `mirror/worker.js` 对外提供（见 [mirror/README.md](mirror/README.md)）
- 用户把 Release 或 R2 镜像当作 pacman 源使用

## 使用

在 `/etc/pacman.conf` 末尾加入：

```ini
[xmengnet]
Server = https://github.com/xmengnet/aur-repo/releases/download/repo
SigLevel = PackageRequired DatabaseRequired
```

如果部署了 R2 镜像（见 [mirror/README.md](mirror/README.md)），把镜像地址放在第一行，
Release 留作兜底：

```ini
[xmengnet]
Server = https://<your-mirror-domain>/archlinux/$arch
Server = https://github.com/xmengnet/aur-repo/releases/download/repo
SigLevel = PackageRequired DatabaseRequired
```

镜像还没同步到新包时 pacman 会自动回退到 Release。

导入仓库公钥（一次性，二选一）：

**A. 手动导入（少装一个包）**

```bash
curl -fsSL https://github.com/xmengnet/aur-repo/releases/download/repo/xmengnet-keyring.asc \
  -o /tmp/xmengnet-keyring.asc
sudo pacman-key --add /tmp/xmengnet-keyring.asc
sudo pacman-key --lsign-key <KEY_ID>
```

**B. 安装 `xmengnet-keyring` 包（本地 .pkg，自动 populate，后续换密钥走包升级）**

先下载包再 `pacman -U`，本地文件默认 `LocalFileSigLevel = Optional`，不要求先信任仓库：

```bash
curl -fLO https://github.com/xmengnet/aur-repo/releases/download/repo/xmengnet-keyring-20261214-1-any.pkg.tar.zst
sudo pacman -U ./xmengnet-keyring-20261214-1-any.pkg.tar.zst
# 包安装时已执行 pacman-key --populate xmengnet
```

如果 `LocalFileSigLevel = Required`，退回方式 A，或先把 `[xmengnet]` 临时设为
`SigLevel = Optional TrustAll` 再 `pacman -Sy xmengnet-keyring`，装完改回
`PackageRequired DatabaseRequired`。

```bash
sudo pacman -Syu
sudo pacman -S <package>
```

> 数据库和每个 `.pkg.tar.zst` 都用同一把密钥签名，所以仓库使用
> `SigLevel = PackageRequired DatabaseRequired`；`<KEY_ID>` 见 Release asset
> `xmengnet-keyring.asc` 的指纹或仓库 Secrets 里的 `REPO_GPG_KEY_ID`。
>
> 两种方式都仍需要在 `pacman.conf` 里写 `[xmengnet]` 和 `Server`：pacman 没有第三方源
> 的自动订阅机制；keyring 包解决的是密钥导入/轮换，不是仓库配置。

### 常见问题

- **首次 `pacman -Sy` 提示密钥未知 / 是否导入公钥**：这是引导阶段，密钥还没进
  pacman 的 keyring。先按 A 手动导入或按 B 安装 keyring 包；我们的密钥没有发布到
  keyserver，直接回答 Y 去 keyserver 取会失败。
- **`paru -U <Release 包 URL>` 报 `.pkg.tar.zst.sig` 404**：该资产是在加单包签名之前
  发布的。跑一次 `sign-packages` workflow 补签即可，之后新构建的包会自动带 `.sig`。
  仓库安装仍然优先用 `pacman -Syu` + `pacman -S <pkg>`。
- **装完 keyring 后仍有 TrustAll**：把 `[xmengnet]` 的 `SigLevel` 改成
  `PackageRequired DatabaseRequired`（或保守的 `DatabaseRequired PackageNever`），
  再 `pacman -Syu`。

## 工作流

构建和发布拆成两个 workflow：`build-repo`（只读 token）负责 matrix `makepkg`，
`publish`（contents: write）由构建完成事件触发，合并数据库、签数据库和单包并上传 Release。

| 触发 | 行为 |
| --- | --- |
| push 到 `main` | 对比上一提交，**只构建 `packages/` 里改动过的包**；全部成功后 `publish` 自动发布 |
| `pull_request` | 只构建改动过的包做校验，不发布 |
| 每周一 03:00 UTC | 全量重建，跟进 `-git` 包和官方依赖升级 |
| `workflow_dispatch`（build-repo） | 默认全量；`packages` 输入可指定单个/多个包，`force_all` 强制全量 |
| `workflow_dispatch`（publish） | 用 `run_id` 重新发布某次构建的产物，不重新编译 |
| `workflow_dispatch`（sign-packages） | 给 Release 里已有但没签名的包补 `.sig`，不重新编译 |
| push 到 `mirror/**` | 部署 R2 镜像的 Worker（需要 `CLOUDFLARE_API_TOKEN`） |

只构建变化的包不会让仓库缺包：`publish` 会先下载已有的 `xmengnet.db`，再用
`repo-add` 把这次的新包合并进去，未变动的条目原样保留。仅修改本 README 或
workflow 的推送会显示 `no package changes; nothing to build`，不会占用构建资源。

**首次初始化**（Release `repo` 还不存在时）需要跑一次全量：

```bash
gh workflow run build-repo -R xmengnet/aur-repo
```

只重建某一个包：

```bash
gh workflow run build-repo -R xmengnet/aur-repo -f packages=quiet-md
```

手动重新发布某次构建（例如上次构建成功但上传失败）：

```bash
gh workflow run publish.yml -R xmengnet/aur-repo -f run_id=<build run id>
```

任一矩阵构建失败时 `publish` 不会运行，避免发布半个仓库。

> 发布 Release 时不要给 `repo` tag 指定 `target` 为含 workflow 改动的提交：
> `GITHUB_TOKEN` 没有 `workflows` scope，创建这种 tag 会被 403 拦下。tag 只是
> 资产容器，默认指向主分支 HEAD 即可。

## R2 镜像（可选）

GitHub Release 在国内下载慢，可以把产物同步到 Cloudflare R2，由 Worker 对外提供：

```text
R2 桶 <bucket>
└── archlinux/x86_64/   数据库、签名、公钥、所有 .pkg.tar.zst
```

- `publish` 在 Release 上传后，用 `rclone` 把同一份文件推到 R2，并删掉数据库里
  已不存在的旧版本（否则 10 GB 免费额度会被历史包吃满）。
- `mirror/worker.js` 从 R2 读对象，只缓存带版本号的包，数据库永远回源，
  透传 `Range` 支持断点续传。
- 没配置 R2 secrets 时整步跳过，Release 照常工作。
- 桶名、域名、账号都不入库：`mirror/wrangler.toml` 被 gitignore，CI 用
  `R2_BUCKET` secret 和 `MIRROR_DOMAIN` variable 现场生成。

配置步骤、配额和客户端写法见 [mirror/README.md](mirror/README.md)。

## 添加一个包

```bash
mkdir -p packages/<pkgname>
cp /path/to/PKGBUILD /path/to/.SRCINFO /path/to/*.patch packages/<pkgname>/
git add packages/<pkgname>
git commit -m "add <pkgname>"
git push
```

矩阵是自动发现的，不需要改 workflow。包目录里必须包含 `PKGBUILD` 及其 `source=()`
引用的本地文件（图标、patch、install 文件等）；`src/`、`pkg/`、`*.pkg.tar.zst` 已被
`.gitignore` 排除。

## 本地验证

```bash
cd packages/<pkgname>
makepkg --syncdeps --cleanbuild
```

CI 额外做了两件事：把 `/etc/makepkg.conf` 的 `debug` 关掉（不发布 `-debug` 包），
并用非 root 用户 `builder` 执行 `makepkg`。

## 当前范围与限制

- 只构建 `x86_64`；`aarch64` 需要 ARM runner 或 QEMU，暂未启用。
- 旧版本包资产不会自动删除，Release 会随发版慢慢变大；后续加 prune。
- 发布目标目前是 GitHub Release；后续可把 publish 的最后一步换成
  `rclone` 同步到服务器 WebDAV/网盘目录，或 R2。
- 签名使用维护者现有 GPG 主密钥；数据库签名由 `gpg --detach-sign` 生成，公钥作为
  Release asset `xmengnet-keyring.asc` 提供。需要 Secrets：`REPO_GPG_KEY_ID`、
  `REPO_GPG_PRIVATE_KEY`、`REPO_GPG_PASSPHRASE`。

## Layout

```text
packages/<pkgname>/PKGBUILD   源
.github/workflows/ci.yml      build + publish
```

发布后的 Release asset 形如：

```text
xmengnet.db
xmengnet.db.tar.gz
xmengnet.files
xmengnet.files.tar.gz
<package>-<version>-x86_64.pkg.tar.zst
```
