# AGY SSH Relay

专为 **Antigravity 2.0 Hub** 设计的离线 SSH 后端预部署插件。

## 解决的问题

当远程 Linux 服务器能通过 SSH 连接，但无法直接访问外网下载 AGY 服务端二进制（且 AGY 原生回退流式上传没有本地缓存和断点续传、220MB+ 文件容易在中途断开）时：

1. **本机带代理断点续传下载并缓存**：自动识别本机 AGY 版本（`app.asar`）与本机代理（环境变量 / Windows 系统代理 / Clash `7897`/`7890`），通过 HTTP `Range` 断点续传下载官方 `language_server-linux-<arch>`，完成 20 字节 ELF 与 SHA-256 校验，默认保留最近 2 个版本缓存。
2. **SSH `gzip` 压缩原子推送**：通过单条压缩流推送到远端 `$HOME/.antigravity-hub-server/bin/<version>-<arch>/language_server`，远端校验 ELF 头与 SHA-256 无误后 `chmod 755` 并原子替换。完成后在 AGY 原生点击“打开 SSH 主机”即可直接跳过下载/上传秒连。
3. **可选运行时代理 / 独立反向隧道**：按主机支持 `none`（默认）、`direct_proxy`（`~/.pam_environment` 指向局域网/组网代理）或 `ssh_reverse_tunnel`（插件托管独立后台 `ssh -N -R` 进程，**绝不修改 `~/.ssh/config`**）。

## 开发与安装

```bash
npm install
npm run build
npm test
npm run install-plugin
```

安装脚本会自动将插件部署到 `~/.gemini/config/plugins/agy-ssh-relay/`（支持 Windows / macOS / Linux）。
