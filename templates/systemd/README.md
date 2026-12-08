# 宿主机 `systemd --user` 托管模板（Linux 开发机推荐方案）

相比容器化，真实 Linux 开发机上运行多机器人体系通常优先使用 **`systemd --user`**：控制面与 Agent CLI 可以直接访问本地 SSH/Git 凭据、企业代理 CLI、`bwrap` 沙箱与本地 Xpra/Chrome CDP 槽位，避免复杂挂载。

## 模板清单

| 文件 | 用途 |
|---|---|
| [delivery-control-plane.service](delivery-control-plane.service) | 托管 L2/L3 Reference Control Plane（`reference-control-plane/src/server.mjs`） |
| [browser-slot@.service](browser-slot@.service) | 按槽位实例托管持久化 Xpra + Chrome（例如 `slot-1` / `slot-2`） |
| [browser-slot-watch@.service](browser-slot-watch@.service) + [browser-slot-watch@.timer](browser-slot-watch@.timer) | 每 2 分钟探活 CDP 端口，挂死自动拉起 |
| [start-gateway-isolated.sh](start-gateway-isolated.sh) | 同机多平台隔离启动 L1 网关（统一规范化 `realpath "$HOME"` 与显式 `PATH`） |
| [run-agent-sandboxed.sh](run-agent-sandboxed.sh) | 基于 Linux `bwrap` 的 OS 级角色沙箱包装（只读角色 `--ro-bind` 源码，屏蔽 `.env` 与 `state.sqlite`） |

## 快速安装示例

```bash
mkdir -p ~/.config/systemd/user ~/.config/multi-agent-delivery
cp templates/systemd/*.service templates/systemd/*.timer ~/.config/systemd/user/

# 示例：配置 slot-1 环境变量
cat > ~/.config/multi-agent-delivery/slot-1.env <<'EOF'
SLOT_DISPLAY=:121
SLOT_CDP_PORT=9223
SLOT_XPRA_PORT=14510
SLOT_PROFILE_DIR=/var/lib/multi-agent-delivery/chrome-slot-1
EOF

systemctl --user daemon-reload
systemctl --user enable --now delivery-control-plane.service
systemctl --user enable --now browser-slot@slot-1.service browser-slot-watch@slot-1.timer
```
