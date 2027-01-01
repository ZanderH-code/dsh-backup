import { resolveRoots, openStore, commandTargets, codeTargets } from './lib/store.js'

const FILE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor', 'notebook_edit', 'delete_file', 'remove_file', 'mcp__docx__save'])
const SHELL_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'shell', 'sh', 'zsh', 'cmd'])
const CODE_TOOLS = new Set(['run_code', 'cua_run_code'])
const POWERSHELL_TOOLS = new Set(['pwsh', 'powershell'])
const DELETE_WORDS = /(?:^|[\s;|&(])(?:Remove-Item|del|erase|rmdir|rd|ri|rm)(?=$|[\s;|&)])/i

export const RECYCLE_PROLOGUE = String.raw`
function Remove-Item {
  [CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium', DefaultParameterSetName = 'Path')]
  param(
    [Parameter(ParameterSetName = 'Path', Position = 0, ValueFromPipeline = $true, ValueFromPipelineByPropertyName = $true)]
    [object[]]$Path,
    [Parameter(ParameterSetName = 'LiteralPath', Mandatory = $true, ValueFromPipelineByPropertyName = $true)]
    [Alias('PSPath', 'LP')]
    [string[]]$LiteralPath,
    [string]$Filter,
    [string[]]$Include,
    [string[]]$Exclude,
    [switch]$Recurse,
    [switch]$Force
  )
  begin {
    $dshInput = New-Object System.Collections.Generic.List[object]
    $dshLiteral = $false
  }
  process {
    if ($PSCmdlet.ParameterSetName -eq 'LiteralPath') {
      $dshLiteral = $true
      foreach ($v in @($LiteralPath)) { if ($null -ne $v) { $dshInput.Add([string]$v) } }
    } elseif ($null -ne $Path) {
      foreach ($v in @($Path)) { if ($null -ne $v) { $dshInput.Add($v) } }
    } elseif ($null -ne $_) {
      $dshInput.Add($_)
    }
  }
  end {
    if ($dshInput.Count -eq 0) { return }
    Add-Type -AssemblyName Microsoft.VisualBasic
    $dshTargets = New-Object System.Collections.Generic.List[string]
    $dshMissing = New-Object System.Collections.Generic.List[string]
    $dshInclude = @($Include | Where-Object { $_ })
    $dshExclude = @($Exclude | Where-Object { $_ })
    $dshFilter = @()
    if ($Filter) { $dshFilter = @($Filter) }
    function Test-DshMatch([string]$Name, [string[]]$Patterns) {
      foreach ($pat in @($Patterns)) {
        if (-not $pat) { continue }
        $wp = New-Object System.Management.Automation.WildcardPattern([string]$pat, [System.Management.Automation.WildcardOptions]::IgnoreCase)
        if ($wp.IsMatch($Name)) { return $true }
      }
      return $false
    }
    function Test-DshIncluded([string]$Name) {
      if ($dshFilter.Count -gt 0 -and -not (Test-DshMatch $Name $dshFilter)) { return $false }
      if ($dshInclude.Count -gt 0 -and -not (Test-DshMatch $Name $dshInclude)) { return $false }
      if ($dshExclude.Count -gt 0 -and (Test-DshMatch $Name $dshExclude)) { return $false }
      return $true
    }
    function Get-DshDirTargets([System.IO.DirectoryInfo]$Dir) {
      $items = New-Object System.Collections.Generic.List[string]
      $skipped = $false
      $children = @(Get-ChildItem -LiteralPath $Dir.FullName -Force:$Force -ErrorAction Stop)
      foreach ($child in $children) {
        if ($child -is [System.IO.DirectoryInfo]) {
          if ($dshExclude.Count -gt 0 -and (Test-DshMatch $child.Name $dshExclude)) { $skipped = $true; continue }
          if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            if (Test-DshIncluded $child.Name) { $items.Add($child.FullName) } else { $skipped = $true }
            continue
          }
          $sub = Get-DshDirTargets $child
          if ($sub.Skipped) {
            $skipped = $true
            foreach ($s in @($sub.Items)) { $items.Add([string]$s) }
          } elseif (Test-DshIncluded $child.Name) {
            $items.Add($child.FullName)
          } else {
            $skipped = $true
            foreach ($s in @($sub.Items)) { $items.Add([string]$s) }
          }
        } else {
          if (Test-DshIncluded $child.Name) { $items.Add($child.FullName) } else { $skipped = $true }
        }
      }
      return @{ Items = @($items); Skipped = $skipped }
    }
    $hasSelectors = ($dshFilter.Count -gt 0) -or ($dshInclude.Count -gt 0) -or ($dshExclude.Count -gt 0)
    foreach ($raw in $dshInput) {
      $text = if ($raw -is [System.IO.FileSystemInfo]) { $raw.FullName } else { [string]$raw }
      if (-not $text) { continue }
      $isLiteral = $dshLiteral -or ($raw -is [System.IO.FileSystemInfo])
      $hasWildcard = (-not $isLiteral) -and [System.Management.Automation.WildcardPattern]::ContainsWildcardCharacters($text)
      $fromPath = if ($hasWildcard) { @(Get-Item -Path $text -Force:$Force -ErrorAction SilentlyContinue) } else { @(Get-Item -LiteralPath $text -Force:$Force -ErrorAction SilentlyContinue) }
      if ($fromPath.Count -eq 0) { $dshMissing.Add($text); continue }
      foreach ($item in $fromPath) {
        if ($null -eq $item) { continue }
        if (-not $hasSelectors) {
          $dshTargets.Add($item.FullName)
          continue
        }
        if ($item -is [System.IO.FileInfo]) {
          if (Test-DshIncluded $item.Name) { $dshTargets.Add($item.FullName) }
          continue
        }
        if ($item -is [System.IO.DirectoryInfo]) {
          if ($dshExclude.Count -gt 0 -and (Test-DshMatch $item.Name $dshExclude)) { continue }
          if ($hasWildcard -and -not $Recurse) { continue }
          if (-not $Recurse) {
            $children = @(Get-ChildItem -LiteralPath $item.FullName -Force:$Force -ErrorAction Stop)
            foreach ($child in $children) {
              if ($child -is [System.IO.FileInfo] -and (Test-DshIncluded $child.Name)) { $dshTargets.Add($child.FullName) }
            }
            continue
          }
          $sub = Get-DshDirTargets $item
          if (-not $sub.Skipped -and (Test-DshIncluded $item.Name)) {
            $dshTargets.Add($item.FullName)
          } else {
            foreach ($s in @($sub.Items)) { $dshTargets.Add([string]$s) }
          }
        }
      }
    }
    if ($dshMissing.Count -gt 0) {
      throw ("找不到要删除的路径，未删除任何文件：" + ($dshMissing -join '；'))
    }
    $unique = @($dshTargets | Select-Object -Unique | Sort-Object)
    $final = New-Object System.Collections.Generic.List[string]
    $sep = [System.IO.Path]::DirectorySeparatorChar
    foreach ($p in $unique) {
      $covered = $false
      foreach ($q in $final) {
        if ($p.Equals($q, [System.StringComparison]::OrdinalIgnoreCase) -or $p.StartsWith($q.TrimEnd($sep) + $sep, [System.StringComparison]::OrdinalIgnoreCase)) { $covered = $true; break }
      }
      if (-not $covered) { $final.Add($p) }
    }
    foreach ($p in $final) {
      if (Test-Path -LiteralPath $p -PathType Container) {
        $any = @(Get-ChildItem -LiteralPath $p -Force:$Force -ErrorAction SilentlyContinue)
        if ($any.Count -gt 0 -and -not $Recurse) { throw ("目录不为空，未删除任何文件；请确认使用 -Recurse：" + $p) }
      }
    }
    foreach ($p in $final) {
      $isDir = Test-Path -LiteralPath $p -PathType Container
      $isFile = Test-Path -LiteralPath $p -PathType Leaf
      if (-not $isDir -and -not $isFile) { continue }
      if (-not $PSCmdlet.ShouldProcess($p, '移入回收站')) { continue }
      try {
        if ($isDir) {
          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
        } else {
          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
        }
      } catch {
        throw ("删除失败：" + $_.Exception.Message)
      }
    }
  }
}
Set-Alias -Name del -Value Remove-Item -Option AllScope -Force
Set-Alias -Name erase -Value Remove-Item -Option AllScope -Force
Set-Alias -Name rd -Value Remove-Item -Option AllScope -Force
Set-Alias -Name rmdir -Value Remove-Item -Option AllScope -Force
Set-Alias -Name ri -Value Remove-Item -Option AllScope -Force
Set-Alias -Name rm -Value Remove-Item -Option AllScope -Force
`
function sessionIdOf(exec) {
  return exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? null
}

function appendNotice(result, text) {
  if (!text) return result
  const suffix = `\n\n提醒：${text}`
  const withNotice = (items) => {
    const copy = items.map((item) => ({ ...item }))
    if (typeof copy[0]?.text === 'string') copy[0].text += suffix
    else copy.push({ type: 'text', text: suffix })
    return copy
  }
  const value = result?.value
  if (value && Array.isArray(value.content)) {
    const content = Array.isArray(result?.content) ? withNotice(result.content) : [{ type: 'text', text: suffix }]
    return {
      ...result,
      content,
      value: { ...value, content: withNotice(value.content) },
    }
  }
  if (Array.isArray(result?.content)) return { ...result, content: withNotice(result.content) }
  return { ...(result || {}), content: [{ type: 'text', text: suffix }] }
}

function noticeText(title, warnings, notices) {
  return [...(warnings.length > 0 ? [`${title}：${warnings.join('；')}`] : []), ...notices].join('。')
}

function commandOf(args) {
  return String(args?.command ?? args?.cmd ?? args?.script ?? '')
}

function codeOf(args) {
  return String(args?.code ?? '')
}

function scriptField(args) {
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof args?.[key] === 'string') return key
  }
  return null
}

export function withRecycleBin(tool, args, warnings) {
  const field = scriptField(args)
  const command = field ? args[field] : ''
  if (!command) return args
  if (tool === 'cmd') {
    if (/\b(?:del|erase|rd|rmdir)\b/i.test(command)) {
      warnings.push('这条 cmd 删除命令绕过了回收站；请改用 PowerShell 的 Remove-Item，文件已尽量在删除前留底')
    }
    return args
  }
  if (!POWERSHELL_TOOLS.has(tool)) {
    if (DELETE_WORDS.test(command) && /\b(?:rm|rmdir|unlink|shred)\b/i.test(command)) {
      warnings.push('这条命令行删除可能绕过回收站；建议改用 PowerShell 的 Remove-Item')
    }
    return args
  }
  if (!DELETE_WORDS.test(command)) return args
  if (command.includes('dshInput')) return args
  return { ...args, [field]: `${RECYCLE_PROLOGUE}\n${command}` }
}

export function apply(ctx, config = {}) {
  install(ctx, config)
}

export function install(ctx, config = {}) {
  const roots = resolveRoots(config)
  const store = openStore(roots, {
    ...(config.maxFileBytes ? { maxFileBytes: config.maxFileBytes } : {}),
    ...(config.maxBytes ? { maxBytes: config.maxBytes } : {}),
  })

  ctx.on('tools/execute', async (exec, next) => {
    const tool = String(exec?.name || '')
    const args = exec.arguments || {}
    const sessionId = sessionIdOf(exec)
    const warnings = []
    const notices = []

    if (FILE_TOOLS.has(tool)) {
      const output = await store.runNestedFileTool(exec, tool, args, sessionId, next, warnings, notices)
      return appendNotice(output, noticeText('以下文件没有留底', warnings, notices))
    }

    if (SHELL_TOOLS.has(tool) || CODE_TOOLS.has(tool)) {
      const program = CODE_TOOLS.has(tool)
      if (!program) {
        const safeArgs = withRecycleBin(tool, args, notices)
        if (safeArgs !== args) exec.arguments = safeArgs
      }
      const text = program ? codeOf(args) : commandOf(args)
      let state = null
      try {
        state = await store.beginShell(tool, text, sessionId, program ? codeTargets : commandTargets, {
          token: exec?.token,
          parentToken: exec?.parent?.token,
          warnings,
          notices,
        })
      } catch (error) {
        warnings.push(`命令执行前留底失败（${error instanceof Error ? error.message : String(error)}），命令继续执行`)
      }
      let output
      let failed = false
      let thrown
      try {
        output = await next()
      } catch (error) {
        failed = true
        thrown = error
      }
      if (state) {
        try {
          await store.afterShell(state)
        } catch (error) {
          warnings.push(`命令执行后留底失败（${error instanceof Error ? error.message : String(error)}），请人工核对本次改动`)
        }
      }
      if (failed) throw thrown
      return appendNotice(output, noticeText('以下内容没有留底', warnings, notices))
    }

    return next()
  })
  return store
}
