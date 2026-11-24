"use strict"
/**
 * runners/powershell-session.js —— PowerShell 族的常驻会话（2026-11-24 会话化裁决）。
 *
 * 与 shell 会话（runners/shell-session.js）共用同一套协议骨架（SessionBase：排队/
 * 请求窗口/哨兵定界/超时销毁），只有两处族特有：
 *
 *   - **请求行 + 脚本文件**：脚本落 `<workdir>/.md-exec/powershell/req-<id>.ps1`
 *     （UTF-8 **带 BOM**——Windows PowerShell 5.1 无 BOM 默认按 ANSI 读，中文即乱码），
 *     请求行 **dot-source** 执行：`. "$__mdx_aux/req-<id>.ps1"`。dot-source 跑在会话
 *     当前作用域，$x = 1 / Set-Location 才跨块持久；`& 文件` 是子作用域，状态会丢。
 *     请求行全 ASCII（b64 不需要——base64 解码在 PS 里反而要拼长表达式），回显与
 *     哨兵互不干扰。
 *   - **宿主回显过滤**：5.1/pwsh 在重定向 stdin 下仍逐行回显 `PS …>` 提示符+输入行
 *     （实测关不掉：PSReadLine 移除无效，宿主行为；实测 127 字符长行不折行——
 *     回显恒为完整单行）。凡 `PS …>` / `>>` 开头的行都是宿主噪音，协议层吞掉。
 *
 * 退出码：`$?` 为准（最后语句成败），失败时回看 `$LASTEXITCODE`（原生 exe 退出码；
 * 请求行前置把上一请求的残留清成 $null，杜绝陈值误报）。块内 `exit` 退出会话进程
 * ——终端语义，下次 acquire 重建。仅本机：PowerShell 族无远端通道（与一次性版同界）。
 *
 * 纯 Node：不依赖 DOM。
 */

const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const { spawn } = require("child_process")
const { preparePScript, findPowerShell } = require("./powershell")
const { SessionBase, LineScanner, EMPTY_RESULT, cap, tail, DEFAULT_MAX_CHARS } = require("./shell-session")

const NOT_FOUND = "未找到 PowerShell：请安装 PowerShell 7（pwsh）或启用 Windows PowerShell，或在引擎配置 powershell.EXE 指向可执行文件"

/** 宿主回显：`PS C:\…>` 提示符 + 命令回显恒为单行前缀；`>>` 是续行提示符。 */
const HOST_ECHO_RE = /^(PS [^>]*>|\s*>>)/

class PowerShellSub extends SessionBase {
  /** @param {{config: object, cwd: string, where: string, auxDir: string}} opts */
  constructor({ config, cwd, where, auxDir }) {
    super()
    this._config = config
    this._cwd = cwd
    this._where = where
    this._auxDir = auxDir
    this._stripPrompts = config.STRIP_PROMPTS ?? true
    this._maxChars = Number(config.MAX_OUTPUT_CHARS ?? DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS
    this._child = null
    this._warmed = false
    this._scanner = new LineScanner(line => this._onLine(line))
  }

  get alive() {
    return !this._dead && (this._child === null || this._child.exitCode === null)
  }

  /** 协议匹配之外，吞掉宿主回显（提示符/续行符开头的行）。 */
  _onLine(line) {
    if (super._onLine(line)) return true
    return HOST_ECHO_RE.test(line)
  }

  /** PS 提示符规则与 bash 不同（`PS C:\…>` / `PS>`），用本族剥离器。 */
  _prepare(source) {
    return preparePScript(source, { stripPrompts: this._stripPrompts })
  }

  _ensureChild() {
    if (this._child) return this._child
    const exe = findPowerShell(this._config)
    if (!exe) throw new Error(NOT_FOUND)
    fs.mkdirSync(this._auxDir, { recursive: true })
    // -NoProfile：不加载用户 profile，老师与学生的会话起点一致。
    // -NonInteractive：块里 Read-Host 等待输入直接失败，而不是把会话挂死。
    const child = spawn(exe, ["-NoLogo", "-NoProfile", "-NonInteractive"], { cwd: this._cwd || undefined, windowsHide: true })
    child.stdin.on("error", () => { /* EPIPE 由 close 统一处理 */ })
    const onData = chunk => this._scanner.feed(String(chunk), this._pending)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    child.on("error", err => {
      this._child = null
      this._dead = true
      this._failPending(`无法启动 PowerShell 会话: ${err.message}`)
    })
    child.on("close", (code, signal) => {
      if (this._child === child) this._child = null
      if (!this._dead) {
        this._dead = true
        this._scanner.flush(this._pending)
        // 块里 exit N 走这里（终端语义）：把退出码如实带回，而不是只说"退出了"
        const detail = signal ? "被信号终止" : `进程退出，退出码 ${code ?? 0}`
        this._failPending(`PowerShell 会话已终止（${detail}）`)
      }
    })
    this._child = child
    // warmup 三行分立（顺序即生效顺序）：
    //   ① 钉 UTF-8（5.1 默认按系统 ANSI=GBK 写重定向 stdout，不钉中文乱码；包 try/catch
    //      ——没有控制台句柄时会抛，那是编码环境问题，不该连累会话）。**必须独立成行**：
    //      与其他语句同行的复合形态下，5.1 的 stdin 宿主拿不到钉住后的编码（实测）。
    //   ② 记住 aux 目录。
    //   ③ 发 READY 哨兵（此前的回显/banner 全在 warm 窗口里吞掉）。
    this._warmed = true
    this._warming = true
    this._warmToken = crypto.randomBytes(8).toString("hex")
    const aux = this._auxDir.replace(/\\/g, "/")
    child.stdin.write(`try{$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{}\n`)
    child.stdin.write(`$global:__mdx_aux='${aux}'; $global:LASTEXITCODE=$null; Write-Output "__MDXREADY__ ${this._warmToken}"\n`)
    return child
  }

  /** 脚本落盘（UTF-8 带 BOM）+ 组短请求行（输出走 UTF-16LE 文件，见类头注释）。 */
  _requestLine(prepared, id, token) {
    const file = path.join(this._auxDir, `req-${id}.ps1`)
    // $? 的捕获必须在脚本文件内部：dot-source 成功后外层的 $? 恒为 True（实测），
    // 看不见脚本内部最后一条语句的成败。末行把真实状态带出来（全局变量，dot-source
    // 当前作用域可见），请求行先置 false 兜「文件没加载起来」。
    const body = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(prepared + "\n$global:__mdx_ok = $?", "utf8"),
    ])
    fs.writeFileSync(file, body)
    const rel = path.basename(file)
    this._pending.outFile = path.join(this._auxDir, `out-${id}.txt`)
    const outFile = this._pending.outFile.replace(/\\/g, "/")
    return `$global:LASTEXITCODE = $null; $global:__mdx_ok = $false; . "$__mdx_aux/${rel}" *> "${outFile}"; `
      + `$ec = if ($__mdx_ok) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }; `
      + `Write-Output "__MDXDONE__ ${id} ${token} $ec"\n`
  }

  /**
   * 输出回收走文件：5.1 的 stdin 循环宿主写重定向 stdout 时不理会
   * [Console]::OutputEncoding（实测恒按系统 ANSI），Node 按 UTF-8 读必乱码；
   * `*> file` 把编码从宿主手里拿走——5.1 缺省 UTF-16LE+BOM，pwsh 缺省 utf8NoBOM，
   * 按 BOM 嗅探解码。代价：块输出不再逐 chunk 流式（文件在哨兵后才读）——
   * 教学块多为短输出，可接受。
   */
  _collectOutput(pending) {
    if (!pending.outFile) return pending.out
    try {
      const buf = fs.readFileSync(pending.outFile)
      let text
      if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.toString("utf16le", 2)
      else text = buf.toString("utf8")
      try { fs.unlinkSync(pending.outFile) } catch { /* keep on failure */ }
      return text.replace(/\r\n/g, "\n")
    } catch {
      return pending.out
    }
  }

  _request(source, opts, resolve) {
    try {
      const child = this._ensureChild()
      const line = this._openWindow(source, opts, resolve)
      if (line == null) return
      child.stdin.write(line)
    } catch (error) {
      resolve(EMPTY_RESULT(error?.message ?? String(error)))
    }
  }

  destroy(reason = "destroy") {
    if (this._dead) return
    this._dead = true
    const child = this._child
    this._child = null
    this._failPending(`PowerShell 会话已终止（${reason}）`)
    if (child) {
      if (process.platform === "win32" && child.pid) {
        // 与 job runner 同理：按进程树杀，免得子孙持管道造成假终止
        try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }) } catch { /* gone */ }
      } else {
        try { child.kill() } catch { /* gone */ }
      }
    }
    try { fs.rmSync(this._auxDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/**
 * 造一个 PowerShell 会话（sessionRun 的 factory 形状）。仅本机单槽——PowerShell 族
 * 没有远端通道，无需 shell 会话那样的目标分槽门面。
 * @param {{ config: object, cwd: string, workdir: string }} opts
 *   cwd = 文档目录（本机块跑在文档目录的语义）；workdir = 文档工作目录（req 文件的家）。
 */
const createPowerShellSession = ({ config, cwd, workdir }) => {
  const sub = new PowerShellSub({
    config,
    cwd: cwd || workdir,
    where: "本机 PowerShell",
    // aux 目录按会话唯一：同一 workdir 上并发/先后多个会话实例（测试套件、超时重建）
    // 互不踩踏——destroy 只删自己这份，不会把别家正在用的 req 文件连坐删掉。
    auxDir: path.join(workdir, ".md-exec", "powershell", crypto.randomBytes(4).toString("hex")),
  })
  return {
    get alive() { return sub.alive },
    eval: (source, opts) => sub.eval(source, opts),
    destroy: reason => sub.destroy(reason),
  }
}

module.exports = { createPowerShellSession, NOT_FOUND }
