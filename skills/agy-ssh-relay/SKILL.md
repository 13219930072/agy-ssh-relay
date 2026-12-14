---
name: agy-ssh-relay
description: >-
  Use whenever the user wants to pre-download Antigravity 2.0 Hub Linux server binaries
  locally, push/sync them over SSH to air-gapped or proxy-restricted remote hosts, inspect
  remote AGY server versions, manage local cached server binaries, or configure per-host
  direct proxy / standalone SSH reverse tunnels without editing ~/.ssh/config.
---

# AGY SSH Relay Workflow

`agy-ssh-relay` eliminates remote `curl` failures and flaky native streaming uploads when
connecting Antigravity 2.0 Hub to Linux hosts over SSH.

## MCP Tools (`agy-ssh-relay_relay`)

- `open_panel`: Open the interactive **SSH Relay** UI panel (`ui://agy-ssh-relay/panel.html`) in the sidebar or side pane.
- `list_hosts`: List parsed `~/.ssh/config` hosts with saved per-host proxy/tunnel settings and live tunnel status.
- `inspect_host`: Run a single batched SSH probe on a host (OS, CPU arch `x64`/`arm64`, glibc, installed AGY versions, running `language_server`, disk free, `gzip`/`sha256sum`, `pam_env` support, current proxy env).
- `download_server`: Resolve the official AGY release URL and download/cache `language_server-linux-<arch>` locally with proxy auto-detection, HTTP `Range` resume, ELF header check, and SHA-256 verification.
- `deploy_server`: End-to-end pre-deployment: inspect remote arch -> download/hit local cache -> check `install.lock.d` -> `gzip` stream over SSH -> verify remote ELF & SHA-256 -> `chmod 755` & atomic `mv` into `~/.antigravity-hub-server/bin/<version>-<arch>/language_server`.
- `configure_remote_proxy`: Write or clear managed `OVERRIDE=` proxy entries in `~/.pam_environment` (`direct_proxy` or `ssh_reverse_tunnel`) and verify in a fresh `ssh -T <host> sh -s` session.
- `tunnel_control`: Start, stop, or inspect an independent background `ssh -N -R` reverse tunnel (`127.0.0.1:<remotePort> -> 127.0.0.1:<localProxyPort>`), never modifying `~/.ssh/config`.
- `cache_manage`: List, prune (keep newest N versions, default 2), or delete locally cached server binaries.

## Recommended Steps

1. Run `inspect_host` on the target host to confirm Linux 64-bit architecture (`x64` or `arm64`) and current AGY server state.
2. Run `deploy_server` to pre-download locally (with resume + caching) and push atomically to the remote host.
3. Only if the remote host cannot reach Google APIs at runtime:
   - If the host can reach the user's local proxy IP (e.g. LAN/VPN), call `configure_remote_proxy` with `mode: "direct_proxy"`.
   - If the host is strictly air-gapped from the local IP, start a managed tunnel via `tunnel_control` (`action: "start"`) and call `configure_remote_proxy` with `mode: "ssh_reverse_tunnel"`.
4. Tell the user they can now open the host in Antigravity ("打开 SSH 主机") and it will skip downloading/uploading and start immediately.
