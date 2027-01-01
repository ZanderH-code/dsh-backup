# dsh-backup

给 DeepSeek Harness 用的留底插件：在 AI 调用工具修改文件、执行命令行或运行代码之前，先把相关文件备份到本机留底目录；之后可以按文件或按快照恢复，执行删除命令时还会把 PowerShell 的 `Remove-Item` 换成移入回收站。

## 支持的 Harness 版本与接口

- 目标接口：DeepSeek Harness **0.3.0-rc.5** 的插件机制。
- 服务端插件入口：`index.js`，导出 `apply(ctx, config)`（以及 `install`、`withRecycleBin`、`RECYCLE_PROLOGUE`）。
- 注入点：监听 `tools/execute`，覆盖文件类工具（`write`、`edit`、`apply_patch`、`str_replace_editor`、`notebook_edit`、`delete_file`、`remove_file`、`mcp__docx__save`）、命令类工具（`pwsh`、`powershell`、`bash`、`shell`、`sh`、`zsh`、`cmd`）和程序类工具（`run_code`、`cua_run_code`）。
- 恢复工具：`bin/restore-mcp.mjs` 是按 stdio MCP 协议实现的工具服务，提供 `list_recent_changes`、`history_for_file`、`restore_file` 三个工具；`bin/restore.mjs` 是命令行入口。

## 安装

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

## 用法

- 安装后无需 AI 主动调用：每次经过 Harness 工具改文件、跑命令或运行代码，插件会自动留底；留底失败不挡住原操作，而是在工具结果里提醒哪些文件没有留底。
- 让 AI 恢复：「把刚才改的文件恢复回去」「撤回刚才的修改」，AI 走 `mcp-restore` 的 `restore_file`。
- 命令行恢复（在仓库目录或任意目录）：

```bash
node bin/restore.mjs list
node bin/restore.mjs history <文件>
node bin/restore.mjs restore-file <文件> [--event ev-000003] [--original]
node bin/restore.mjs restore-snapshot <事件号>
```

## 配置项

| 配置项 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `workspaceRoot` | `WORKBENCH_WORKSPACE` | 当前工作目录 | 要保护的工作区根目录 |
| `backupRoot` | `WORKBENCH_BACKUP_ROOT` | `$DSH_HOME/dsh-backups`（未设 `DSH_HOME` 时为家目录下的 `dsh-backups`） | 留底数据和事件记录目录 |
| `maxFileBytes` | — | `209715200`（200 MiB） | 单个文件留底上限，超过则跳过并在结果里说明 |
| `maxBytes` | — | `2147483648`（2 GiB） | 留底目录总容量上限，超过时裁剪旧内容 |
| — | `WORKBENCH_BACKUP_NO_WATCH` | 未设置 | 设为 `1` 时不启用文件监听 |
| — | `WORKBENCH_INSTALL_ROOT`、`WORKBENCH_INSTALL_DIR`、`WORKBENCH_CORE_DIR`、`WORKBENCH_APP_DIR`、`WORKBENCH_DATA_DIR` | 未设置 | 额外的“禁止恢复到的程序目录”列表，按部署环境注入 |

恢复路径不能是备份目录本身、系统目录或以上程序目录；新建的文件可以撤回，恢复前当前内容也会先留底。

## 测试

需要 Node.js（开发时使用 Node 26）并支持 Linux；PowerShell 回收站包装只在 Windows PowerShell 下生效，其它平台的相关用例会按平台跳过或只测生成结果。

```bash
node --test
```

测试全部使用临时目录和合成文本，不访问外网或真实服务。`tools/` 下的 `bench-*.mjs`、`fuzz-backup.mjs`、`exhaust-backup.mjs`、`interleave-child.mjs` 是独立的基准/故障注入脚本，不随 `node --test` 自动运行。

## 已知限制

- 只覆盖经 Harness 工具调用产生的改动；使用者在 Word 等程序里手动修改、别的程序直接改磁盘，不在留底范围内。
- 留底内容未加密，注意留底目录本身的访问权限和磁盘占用。
- 删除命令的回收站替换只对 Windows PowerShell 生效；`cmd` 下的 `del`/`rd` 等会绕过回收站，只给出提醒并尽量在删除前留底。
- 恢复会覆盖当前文件；恢复接口会先留底再写入，但仍建议在恢复后核对内容。

## 与原内部实现的边界

- 本仓库是独立、脱敏后的公开版本：去掉了原工作台专用的安装器、启动脚本、更新器和内部目录约定，不包含任何内部地址、证书或账号。
- 目录保护和默认留底目录使用的环境变量统一改成 `WORKBENCH_*` / `dsh-backups`；如果原来的启动脚本还在用旧变量名，需要改用新名字或在启动器里做映射。
- `fixtures/v1.0.3/` 是测试用的历史版本留底格式样本，只用合成数据，用来验证旧留底目录的兼容性。
