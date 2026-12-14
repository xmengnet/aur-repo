# aur-repo

用 GitHub Actions 构建 AUR 包，并把构建产物发布成一个自建 pacman 二进制源。

- PKGBUILD 写在本仓库 `packages/<pkgname>/`（从 [AUR](https://aur.archlinux.org/) 同步）
- 推送后在工作流里用 `makepkg` 在 `archlinux:base-devel` 容器中构建
- 构建全部通过后，`repo-add` 更新数据库，连同 `.pkg.tar.zst` 一起上传到固定 tag 的 GitHub Release `repo`
- 用户把该 Release 当作 pacman 源使用

## 使用

在 `/etc/pacman.conf` 末尾加入：

```ini
[xmengnet]
Server = https://github.com/xmengnet/aur-repo/releases/download/repo
SigLevel = Optional TrustAll
```

```bash
sudo pacman -Syu
sudo pacman -S <package>
```

> 当前仓库**未签名**，所以用 `Optional TrustAll`。签名方案见下方 Roadmap；开启后请改成
> `SigLevel = DatabaseRequired PackageNever` 并导入仓库公钥。

## 工作流

| 触发 | 行为 |
| --- | --- |
| push 到 `main`（`packages/**` 或工作流本身变化） | 发现 `packages/*/PKGBUILD`，矩阵构建全部包，成功后发布 |
| `pull_request` | 只构建校验，不发布 |
| 每周一 03:00 UTC | 全量重建，跟进 `-git` 包和官方依赖升级 |
| `workflow_dispatch` | 手动全量构建并发布 |

任一矩阵构建失败时 `publish` 不会运行，避免发布半个仓库。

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
- 未签名。计划用专用 GPG 密钥 `repo-add -s -k` 签数据库，并在 Release 里提供公钥。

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
