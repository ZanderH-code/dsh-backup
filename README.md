# dsh-backup

## 中文

### 简介

给 DeepSeek Harness 用的留底插件：在 AI 调用工具修改文件、执行命令行或运行代码之前，先把相关文件备份到本机留底目录；之后可以按文件或按快照恢复，执行删除命令时还会把 PowerShell 的 `Remove-Item` 换成移入回收站。

### 支持的 Harness 版本与接口

- 目标接口：DeepSeek Harness 0.3.0-rc.5 的插件机制。
- 服务端插件入口：`index.js`，导出 `apply(ctx, config)`（以及 `install`、`withRecycleBin`、`RECYCLE_PROLOGUE`）。
- 注入点：监听 `tools/execute`，覆盖文件类工具（`write`、`edit`、`apply_patch`、`str_replace_editor`、`notebook_edit`、`delete_file`、`remove_file`、`mcp__docx__save`）、命令类工具（`pwsh`、`powershell`、`bash`、`shell`、`sh`、`zsh`、`cmd`）和程序类工具（`run_code`、`cua_run_code`）。
- 恢复工具：`bin/restore-mcp.mjs` 是按 stdio MCP 协议实现的工具服务，提供 `list_recent_changes`、`history_for_file`、`restore_file` 三个工具；`bin/restore.mjs` 是命令行入口。

### 安装

本仓库尚未发布到 npm，可以先放在本地目录，再按 Harness 0.3.0-rc.5 的 profile / 配置补丁（`cordis.patch.yml`）方式加载：

```yaml
- insert:
    - id: workbench-backup
      name: 'dsh-backup'
      config:
        workspaceRoot: !!js process.env.WORKBENCH_WORKSPACE
        backupRoot: !!js process.env.WORKBENCH_BACKUP_ROOT
```

如果用本地路径加载，把 `name` 改成 `dsh-backup` 对应包的解析路径（或在 profile 里安装该本地包）。

恢复 MCP 服务单独按 Harness 的 MCP 客户端配置加载：

```yaml
- insert:
    - id: mcp-restore
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: restore
        transport: stdio
        command: node
        args:
          - /path/to/dsh-backup/bin/restore-mcp.mjs
        env:
          WORKBENCH_BACKUP_ROOT: !!js process.env.WORKBENCH_BACKUP_ROOT
          WORKBENCH_WORKSPACE: !!js process.env.WORKBENCH_WORKSPACE
```

### 用法

- 安装后无需 AI 主动调用：每次经过 Harness 工具改文件、跑命令或运行代码，插件会自动留底；留底失败不挡住原操作，而是在工具结果里提醒哪些文件没有留底。
- 让 AI 恢复：「把刚才改的文件恢复回去」「撤回刚才的修改」，AI 走 `mcp-restore` 的 `restore_file`。
- 命令行恢复（在仓库目录或任意目录）：

```bash
node bin/restore.mjs list
node bin/restore.mjs history <文件>
node bin/restore.mjs restore-file <文件> [--event ev-000003] [--original]
node bin/restore.mjs restore-snapshot <事件号>
```

### 配置项

| 配置项 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `workspaceRoot` | `WORKBENCH_WORKSPACE` | 当前工作目录 | 要保护的工作区根目录 |
| `backupRoot` | `WORKBENCH_BACKUP_ROOT` | `$DSH_HOME/dsh-backups`（未设 `DSH_HOME` 时为家目录下的 `dsh-backups`） | 留底数据和事件记录目录 |
| `maxFileBytes` | — | `209715200`（200 MiB） | 单个文件留底上限，超过则跳过并在结果里说明 |
| `maxBytes` | — | `2147483648`（2 GiB） | 留底目录总容量上限，超过时裁剪旧内容 |
| — | `WORKBENCH_BACKUP_NO_WATCH` | 未设置 | 设为 `1` 时不启用文件监听 |
| — | `WORKBENCH_INSTALL_ROOT`、`WORKBENCH_INSTALL_DIR`、`WORKBENCH_CORE_DIR`、`WORKBENCH_APP_DIR`、`WORKBENCH_DATA_DIR` | 未设置 | 额外的“禁止恢复到的程序目录”列表，按部署环境注入 |

恢复路径不能是备份目录本身、系统目录或以上程序目录；新建的文件可以撤回，恢复前当前内容也会先留底。

### 测试

需要 Node.js（开发时使用 Node 26）并支持 Linux；PowerShell 回收站包装只在 Windows PowerShell 下生效，其它平台的相关用例会按平台跳过或只测生成结果。

```bash
node --test
```

测试全部使用临时目录和合成文本，不访问外网或真实服务。`tools/` 下的 `bench-*.mjs`、`fuzz-backup.mjs`、`exhaust-backup.mjs`、`interleave-child.mjs` 是独立的基准/故障注入脚本，不随 `node --test` 自动运行。

### 已知限制

- 只覆盖经 Harness 工具调用产生的改动；使用者在 Word 等程序里手动修改、别的程序直接改磁盘，不在留底范围内。
- 留底内容未加密，注意留底目录本身的访问权限和磁盘占用。
- 删除命令的回收站替换只对 Windows PowerShell 生效；`cmd` 下的 `del`/`rd` 等会绕过回收站，只给出提醒并尽量在删除前留底。
- 恢复会覆盖当前文件；恢复接口会先留底再写入，但仍建议在恢复后核对内容。

### 与原内部实现的边界

- 本仓库是独立、脱敏后的公开版本：去掉了原工作台专用的安装器、启动脚本、更新器和内部目录约定，不包含任何内部地址、证书或账号。
- 目录保护和默认留底目录使用的环境变量统一改成 `WORKBENCH_*` / `dsh-backups`；如果原来的启动脚本还在用旧变量名，需要改用新名字或在启动器里做映射。
- `fixtures/v1.0.3/` 是测试用的历史版本留底格式样本，只用合成数据，用来验证旧留底目录的兼容性。

---

## English

### Overview

A backup plugin for DeepSeek Harness: before the AI modifies files, runs shell commands, or executes code through tools, it backs up the affected files to a local backup directory. Files can later be restored individually or by snapshot, and PowerShell `Remove-Item` calls are redirected to the recycle bin.

### Supported Harness version and interface

- Target interface: DeepSeek Harness 0.3.0-rc.5 plugin mechanism.
- Server entry: `index.js`, exporting `apply(ctx, config)` (plus `install`, `withRecycleBin`, and `RECYCLE_PROLOGUE`).
- Hook: listens to `tools/execute` for file tools (`write`, `edit`, `apply_patch`, `str_replace_editor`, `notebook_edit`, `delete_file`, `remove_file`, `mcp__docx__save`), shell tools (`pwsh`, `powershell`, `bash`, `shell`, `sh`, `zsh`, `cmd`), and code tools (`run_code`, `cua_run_code`).
- Restore tools: `bin/restore-mcp.mjs` is a stdio MCP server exposing `list_recent_changes`, `history_for_file`, and `restore_file`; `bin/restore.mjs` is the command-line entry point.

### Installation

This repository has not been published to npm yet. Place it in a local directory and load it through the Harness 0.3.0-rc.5 profile / config patch (`cordis.patch.yml`):

```yaml
- insert:
    - id: workbench-backup
      name: 'dsh-backup'
      config:
        workspaceRoot: !!js process.env.WORKBENCH_WORKSPACE
        backupRoot: !!js process.env.WORKBENCH_BACKUP_ROOT
```

When loading from a local path, set `name` to the resolved path of the `dsh-backup` package (or install the local package in the profile).

Load the restore MCP server separately through the Harness MCP client config:

```yaml
- insert:
    - id: mcp-restore
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: restore
        transport: stdio
        command: node
        args:
          - /path/to/dsh-backup/bin/restore-mcp.mjs
        env:
          WORKBENCH_BACKUP_ROOT: !!js process.env.WORKBENCH_BACKUP_ROOT
          WORKBENCH_WORKSPACE: !!js process.env.WORKBENCH_WORKSPACE
```

### Usage

- No explicit AI call is needed: every file edit, shell command, or code run through Harness tools is backed up automatically. A backup failure does not block the original operation; instead, the tool result notes which files were not backed up.
- Ask the AI to restore files, e.g. "restore the files that were just changed" or "undo the last edit"; the assistant calls `restore_file` through `mcp-restore`.
- Command-line restore (from the repository directory or any directory):

```bash
node bin/restore.mjs list
node bin/restore.mjs history <file>
node bin/restore.mjs restore-file <file> [--event ev-000003] [--original]
node bin/restore.mjs restore-snapshot <event-id>
```

### Configuration

| Option | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `workspaceRoot` | `WORKBENCH_WORKSPACE` | Current working directory | Workspace root to protect |
| `backupRoot` | `WORKBENCH_BACKUP_ROOT` | `$DSH_HOME/dsh-backups` (`dsh-backups` under the home directory when `DSH_HOME` is unset) | Backup data and event-log directory |
| `maxFileBytes` | — | `209715200` (200 MiB) | Per-file backup limit; larger files are skipped and reported |
| `maxBytes` | — | `2147483648` (2 GiB) | Total backup-directory limit; older content is pruned when exceeded |
| — | `WORKBENCH_BACKUP_NO_WATCH` | Unset | Set to `1` to disable file watching |
| — | `WORKBENCH_INSTALL_ROOT`, `WORKBENCH_INSTALL_DIR`, `WORKBENCH_CORE_DIR`, `WORKBENCH_APP_DIR`, `WORKBENCH_DATA_DIR` | Unset | Extra "program directories that must not be restored into", injected per deployment |

Restore targets cannot be the backup directory itself, system directories, or the program directories listed above. Newly created files can be reverted, and the current content is backed up before any restore write.

### Tests

Requires Node.js (Node 26 used during development) on Linux; the PowerShell recycle-bin wrapper only takes effect on Windows PowerShell, and related test cases are skipped or only check generated text on other platforms.

```bash
node --test
```

All tests use temporary directories and synthetic text and never access the network or real services. The scripts under `tools/` (`bench-*.mjs`, `fuzz-backup.mjs`, `exhaust-backup.mjs`, `interleave-child.mjs`) are standalone benchmark/fault-injection helpers and are not run automatically by `node --test`.

### Known limitations

- Only changes made through Harness tool calls are covered; manual edits by users in Word or other programs, or direct disk writes by other processes, are out of scope.
- Backup contents are not encrypted; protect access to the backup directory and watch disk usage.
- Recycle-bin replacement for delete commands only applies to Windows PowerShell; `del`/`rd` under `cmd` bypass the recycle bin and only produce a warning while trying to back up before deletion.
- Restore overwrites the current file; the restore API backs up the current content first, but reviewing the restored file afterward is still recommended.

### Boundaries relative to the original internal implementation

- This repository is a standalone, sanitized public version: the original workbench-specific installer, launcher scripts, updater, and internal directory conventions were removed, and it contains no internal addresses, certificates, or accounts.
- Directory protection and the default backup directory use the unified `WORKBENCH_*` environment variables and `dsh-backups`; if an existing launcher still sets the old variable names, update it or map them there.
- `fixtures/v1.0.3/` is a historical backup-format fixture for tests, using only synthetic data to verify compatibility with older backup directories.
