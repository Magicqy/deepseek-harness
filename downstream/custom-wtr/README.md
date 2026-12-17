# 自管 Git 工作树切换（custom-wtr）

这是独立的 DSH Desktop 插件。通过插件管理器安装本地压缩包后，当前 Profile 下允许使用这些工具的会话都可切换工作区，不依赖 Forge 或个人配置预设。当前版本接受 DSH `^0.3.0-rc.2`（[兼容策略](../COMPATIBILITY.md)），需要本机 Git 支持 `worktree list --porcelain -z` 和 `rev-parse --path-format=absolute`。

- `enter_worktree_by_path({ path })`：传入项目脚本返回的工作树根绝对路径。可以从主检出进入外部工作树，也可以在同仓库的工作树之间直接切换。
- `exit_worktree_by_path({})`：返回会话启动目录，包括启动时所在的子目录。若会话本身从工作树启动，返回的就是该工作树；要去主检出，按路径进入主检出。

成功时返回 `path`（当前目录）和 `origin`（会话起点）。宿主保存工作区变更，后续相对路径和工作区权限跟随新目录，已运行的进程不会迁移。插件不创建分支、不修改检出范围、不清理工作树。清理前请先确认当前路径已离开目标工作树。

仅支持本地会话。目标必须在起始仓库的 Git 登记表内，并通过检出根、共享 Git 目录和附加工作树反向指针校验。完全权限下不额外询问；其他模式切换前需要宿主单次批准，未批准或无法核验时不切换。插件配置 `timeoutMs` 限制单轮 Git 核验时间，`graceMs` 控制进程终止宽限期，`maxOutputBytes` 限制每个命令的输出大小。

## 打包和验证

在 DSH Desktop 的 PowerShell 环境中，从本目录运行以下命令。使用 Desktop 提供的 `node` 和 `DSH_INSTALL_DIR`，不要指向旧源码分支的运行时。测试在系统临时目录内创建独立 Git 仓库，用真实宿主服务加载待测插件；不安装插件，也不修改当前 Profile。

```powershell
$out = New-Item -ItemType Directory -Force ../../dist/custom-wtr
$file = npm pack --ignore-scripts --silent --pack-destination $out.FullName
$env:WTR_PACKAGE = Join-Path $out.FullName $file
node desktop.test.mjs
```
