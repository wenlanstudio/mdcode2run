"use strict"
/**
 * runners/powershell.js —— 一次性执行 PowerShell 代码块（本机）。
 *
 * 与 shell runner 的 exec 原型同形：spawn 一个进程、跑完即断、没有常驻会话。
 * 不把它做成 shell 族第二个执行器的理由：解析器、提示符、引号规则都不是一套。
 * local shell 旋钮（shell.LOCAL_SHELL）管的是「同一个 bash 装在哪」，换不了语言；
 * 混用会让 ```bash 的语义随机器配置漂移，讲义就不再有可复现的执行环境。
 *
 * 编码：Node 侧按 UTF-8 解码子进程输出，所以脚本前缀把 PowerShell 的输出编码
 * 钉成 UTF-8。Windows PowerShell 5.1 默认用系统 ANSI 代码页（中文机器上是 GBK），
 * 不钉的话中文输出到卡片上就是乱码。前缀包在 try/catch 里——没有控制台句柄时
 * 赋值会抛，但那是编码问题，不该连累用户脚本。
 * 已知外观代价：5.1 的 -Command 出错时会把整段命令文本回显到 stderr，学生会在
 * 错误卡片上看到这一行前缀。换 -File/临时脚本能消掉，但要额外管文件与执行策略，
 * 不值得——错误信息的主体仍是用户自己的脚本与 PowerShell 的原话。
 */

const fs = require("fs")
const path = require("path")
const { spawn } = require("child_process")

const DEFAULT_TIMEOUT = 60000
const DEFAULT_MAX_CHARS = Number.POSITIVE_INFINITY

/** 输出上限：默认不截断（与 shell runner 同口径，终端工具如实打印）；MAX_OUTPUT_CHARS 可按需收窄。 */
const cap = (text, maxChars) => {
  if (!text || text.length <= maxChars) return text
  return text.slice(0, maxChars) + "\n...（已截断）"
}

/** 输出编码前缀：`;` 收尾，直接拼在用户脚本前面（只改编码，不碰脚本任何一行）。 */
const ENCODING_PREFIX = "try{$OutputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)}catch{};"

/**
 * 剥掉讲义里「会话实录」式的 PS 提示符（`PS C:\Users\me> cmd`、`PS>`）。
 * PowerShell 没有名为 PS 的命令，行首 `PS` + 空格/`>` 只可能是提示符；
 * `PSCustomObject` / `$PSVersionTable` 不含分隔，不受影响。
 * STRIP_PROMPTS=false 可关（块里的 here-string 恰好保存提示符形状的数据时）。
 */
const PROMPT_RE = /^\s*PS(?:\s+[^>\r\n]*)?>\s?/
const preparePScript = (raw, { stripPrompts = true } = {}) => {
  if (!raw) return null
  const lines = String(raw).split(/\r?\n/).map(line => (stripPrompts ? line.replace(PROMPT_RE, "") : line))
  return lines.join("\n").trim() || null
}

// ── 本机 PowerShell 定位 ────────────────────────────────────────────────

/**
 * 找本机 PowerShell：引擎配置 `powershell.EXE` 显式指定优先，否则先 PATH 上的
 * pwsh（PowerShell 7：UTF-8 默认、语法完整），再回退 Windows PowerShell 5.1。
 * 与 bash 不同，Store 的 pwsh 别名是真程序（不是 WSL 存根），不必排除 WindowsApps。
 */
const findPowerShell = (config = {}) => {
  const configured = String(config.EXE ?? "").trim()
  if (configured) return configured
  const isWin = process.platform === "win32"
  const names = isWin ? ["pwsh.exe", "powershell.exe"] : ["pwsh"]
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name)
      try { if (fs.existsSync(candidate)) return candidate } catch { /* 不可读的 PATH 项跳过 */ }
    }
  }
  if (!isWin) return null
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], "C:\\Program Files"].filter(Boolean)
  const known = [
    ...roots.map(root => path.join(root, "PowerShell", "7", "pwsh.exe")),
    path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ]
  return known.find(c => { try { return fs.existsSync(c) } catch { return false } }) ?? null
}

/**
 * 超时终止：Windows 上 child.kill() 只杀 PowerShell 包装进程，子孙进程会继续持有
 * stdio 管道、close 迟迟不来（"假终止"）——按 PID 杀整棵树，与 job runner 同一处理。
 */
const killTree = child => {
  if (process.platform === "win32" && child.pid) {
    try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }) } catch { /* already gone */ }
  } else {
    try { child.kill() } catch { /* already gone */ }
  }
}

// ── 执行 ────────────────────────────────────────────────────────────────

/**
 * 一次性执行一个 PowerShell 代码块。
 * @param {string} script 已剥提示符的脚本
 * @param {{config?: object, cwd?: string, timeout?: number,
 *   onChunk?: (c: {stream: "stdout"|"stderr", text: string}) => void}} [opts]
 *   timeout 优先于 config.TIMEOUT（宿主 --timeout 能管单次执行）。
 * @returns {Promise<{ok:boolean, code:number, stdout:string, stderr:string, note:string}>}
 * @throws 找不到 PowerShell 时
 */
const runPowerShell = (script, { config = {}, cwd, timeout, onChunk } = {}) => {
  const exe = findPowerShell(config)
  if (!exe) throw new Error("未找到 PowerShell：请安装 PowerShell 7（pwsh）或在引擎配置 powershell.EXE 指向可执行文件")
  const limit = Number(timeout ?? config.TIMEOUT ?? DEFAULT_TIMEOUT) || DEFAULT_TIMEOUT
  const maxChars = Number(config.MAX_OUTPUT_CHARS ?? DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS
  // -NoProfile：不加载用户 profile，老师与学生的执行环境一致。
  // -NonInteractive：块里等输入（Read-Host 等）直接失败，而不是把界面挂死。
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ENCODING_PREFIX + script]
  return new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    const child = spawn(exe, args, { cwd: cwd || process.cwd(), windowsHide: true })
    const timer = setTimeout(() => {
      settled = true
      killTree(child)
      resolve({ ok: false, code: -1, stdout: cap(stdout, maxChars), stderr: cap(stderr, maxChars), note: `超时（>${Math.round(limit / 1000)}s），已终止` })
    }, limit)
    // setEncoding 而非 chunk.toString("utf8")：后者会在 chunk 边界切坏多字节字符
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", chunk => {
      if (stdout.length <= maxChars) stdout += chunk
      onChunk?.({ stream: "stdout", text: chunk })
    })
    child.stderr.on("data", chunk => {
      if (stderr.length <= maxChars) stderr += chunk
      onChunk?.({ stream: "stderr", text: chunk })
    })
    child.on("error", err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on("close", (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const exit = code ?? (signal ? -1 : 0)
      resolve({ ok: exit === 0, code: exit, stdout: cap(stdout, maxChars), stderr: cap(stderr, maxChars), note: "" })
    })
  })
}

module.exports = {
  runPowerShell,
  preparePScript,
  findPowerShell,
}
