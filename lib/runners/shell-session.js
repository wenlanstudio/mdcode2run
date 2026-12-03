"use strict"
/**
 * runners/shell-session.js —— shell 族的常驻会话（2026-11-24 会话化裁决）。
 *
 * 与 python/java 会话同构：同文档的块共享 cwd 与环境变量（教程讲义的终端流水账
 * 从此不用逐块改写成自包含）。核心机制（协议前提都在 Git Bash / CentOS 真机验过）：
 *
 *   - 脚本以 **base64 单行内联**喂给会话：`eval "$(printf '%s' 'B64' | base64 -d)"`。
 *     必须跑在会话 shell 本体（eval），不能 bash -c 子进程——子进程里的 cd 会随进程
 *     死掉，跨块状态就是空话。单行内联还天然免疫多行脚本吞哨兵（未闭合引号/heredoc
 *     把后续行当正文）的问题，也没有落盘临时文件的清理负担。
 *   - 哨兵行 `__MDXDONE__ <id> <token> <ec>` 定界一次请求；token 每请求随机
 *     （crypto.randomBytes(8)），用户脚本撞不出来。块内 `read` 等 stdin 读取吃不到
 *     会话输入——会话 stdin 只被 runner 写入。warmup（`__MDXREADY__`）先于第一个
 *     请求写入，stdin 顺序保证 banner/motd/首屏噪音都在 warm 窗口里被吞掉。
 *   - 块内 `exit` 会退出会话 shell（终端语义：exit 就是关终端）；下次 acquire 重建、
 *     状态归零，与 python/java 的「重试即恢复、状态丢失」同一口径。
 *   - stdout/stderr 在单一流里天然合流（本地子进程单管道、ssh shell 通道单流），
 *     不做人工分流；失败时 error = 退出码 + 输出尾部，保证错误正文可见。
 *
 * 门面（createShellSession）按 resolveTarget 的结果分目标持有子会话（local 与
 * user@host:port 各一个）——同一文档混合本机/多远端块互不串台；子会话死亡由门面
 * 在下次 eval 时重建该目标。远端走持久 ssh2 连接 + shell 通道（pty:false，无回显），
 * 连接管理复用 runners/ssh-conn.js。串行排队、**静默看门狗**（超时=无输出上限，
 * 输出活动即续期）、win32 taskkill 树杀——全部照 runners/python-session.js 的既有模式。
 *
 * 纯 Node：不依赖 DOM。
 */

const crypto = require("crypto")
const { spawn } = require("child_process")
const { prepareScript, resolveTarget, localShellSpec, sudoFeed } = require("./shell")
const { connectRemote, loadSsh2 } = require("./ssh-conn")

const DEFAULT_CONNECT_TIMEOUT = 15000
/** 输出上限：默认不截断（终端工具如实打印）；MAX_OUTPUT_CHARS 可按需收窄。 */
const DEFAULT_MAX_CHARS = Number.POSITIVE_INFINITY
/** 失败时 error 里附带的输出尾部上限。 */
const TAIL_CHARS = 1500

/**
 * ANSI 转义序列剥离（CSI / OSC）。远端交互 shell 即使 pty:false 仍按登录 shell
 * 渲染 `ls --color` 与带色 PS1；执行面板是 `<pre>{{ text }}</pre>`，不解释控制字符，
 * 原样透传就是 `ESC[0mESC[01;34m.` 那串乱码（讲义 §0 的 ls -la 实测）。
 *
 * 在**行级**剥而不是 chunk 级：序列本身不含 \n，行缓冲攒满一行后再剥，天然免疫
 * chunk 边界把 `ESC[` 与 `0m` 切散的问题。幂等，重复剥无害。
 */
const ANSI_RE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g
const stripAnsi = text => String(text ?? "").replace(ANSI_RE, "")

const SENTINEL_RE = /^__MDXDONE__ (\d+) ([0-9a-f]{16}) (-?\d+)$/
const READY_RE = /^__MDXREADY__ ([0-9a-f]{16})$/

const cap = (text, maxChars) => {
  if (!text || text.length <= maxChars) return text
  return text.slice(0, maxChars) + "\n...（已截断）"
}

const tail = text => {
  const t = String(text ?? "").trim()
  return t.length <= TAIL_CHARS ? t : "…" + t.slice(-TAIL_CHARS)
}

const EMPTY_RESULT = error => ({ ok: false, kind: "none", stdout: "", text: "", error })

/** 把一块脚本变成一行会话输入（eval 内联，当前 shell 作用域执行）。 */
const inlineLine = (script, id, token) => {
  const b64 = Buffer.from(String(script), "utf8").toString("base64")
  return `eval "$(printf '%s' '${b64}' | base64 -d)"; printf '__MDXDONE__ ${id} ${token} %s\\n' "$?"\n`
}

/**
 * 行式输出扫描：按行切数据流，哨兵/warm 行被协议消费，其余行进当前请求窗口并外发。
 * 没有挂起请求时的输出（跨块后台进程的迟到输出）按终端语义丢弃。
 *
 * 每行在交给协议匹配与输出窗口**之前**剥掉 ANSI（含带色 PS1）——这样远端提示符
 * 过滤拿到的是纯文本，输出窗口也不会把颜色控制字符当作可见内容。
 */
class LineScanner {
  constructor(onRequestLine) {
    this._buf = ""
    this._onRequestLine = onRequestLine
  }

  feed(chunk, pending) {
    if (pending?.touch) pending.touch()   // 静默看门狗：任何输出活动都续期
    this._buf += chunk
    let idx
    while ((idx = this._buf.indexOf("\n")) >= 0) {
      const line = stripAnsi(this._buf.slice(0, idx)).replace(/\r$/, "")
      this._buf = this._buf.slice(idx + 1)
      if (this._onRequestLine(line)) continue
      if (pending) {
        pending.out += line + "\n"
        pending.onChunk?.({ stream: "stdout", text: line + "\n" })
      }
    }
  }

  /** 会话死亡时冲掉残尾，让最后半行也进窗口（错误诊断常在末行）。 */
  flush(pending) {
    const rest = stripAnsi(this._buf).replace(/\r$/, "")
    this._buf = ""
    if (rest && pending) {
      pending.out += rest + "\n"
      pending.onChunk?.({ stream: "stdout", text: rest + "\n" })
    }
  }
}

// ── 子会话公共骨架（排队/超时/收尾） ────────────────────────────────────

class SessionBase {
  constructor() {
    this._dead = false
    this._pending = null
    this._nextId = 1
    this._queue = Promise.resolve()
    this._warming = false
    this._warmToken = ""
    // 子类构造完补上：_config/_where/_stripPrompts/_maxChars
  }

  get alive() {
    return !this._dead
  }

  eval(source, opts = {}) {
    if (this._dead) return Promise.resolve(EMPTY_RESULT("Shell 会话已终止"))
    const run = () => new Promise(resolve => this._request(source, opts, resolve))
    const next = this._queue.then(run, run)
    this._queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** 单行协议匹配；返回 true 表示该行已被消费（不进用户窗口）。 */
  _onLine(line) {
    const pending = this._pending
    const done = SENTINEL_RE.exec(line)
    if (done && pending && Number(done[1]) === pending.id && done[2] === pending.token) {
      this._finish(pending, Number(done[3]))
      return true
    }
    if (this._warming) {
      const ready = READY_RE.exec(line)
      if (ready && ready[1] === this._warmToken) this._warming = false
      return true   // warmup 期间全部吞掉（banner/motd/提示符噪音）
    }
    return false
  }

  _finish(pending, ec) {
    clearTimeout(pending.timer)
    if (this._pending === pending) this._pending = null
    // 输出回收钩子：族可能有别的取回通道（PowerShell 走 UTF-16LE 文件绕开宿主编码）
    // 那条通道不经过 LineScanner，在这里再剥一次（幂等）保证所有族的结果一致干净。
    const raw = (this._collectOutput ? this._collectOutput(pending) : pending.out) ?? ""
    const out = cap(stripAnsi(raw), this._maxChars)
    const ok = ec === 0
    pending.resolve({
      ok,
      kind: out.trim() ? "text" : "none",
      stdout: out,
      text: [this._where, `退出码 ${ec}`].filter(Boolean).join(" · "),
      error: ok ? "" : `退出码 ${ec}${out.trim() ? `\n${tail(out)}` : ""}`,
    })
  }

  /** 块体预处理（剥提示符）；族各有各的规则，子类可覆写（PowerShell 用 preparePScript）。 */
  _prepare(source) {
    return prepareScript(source, { stripPrompts: this._stripPrompts })
  }

  /** 开一个请求窗口并定超时；返回要写进会话输入的一行（空块返回 null 且已 resolve）。 */
  _openWindow(source, opts, resolve) {
    const prepared = this._prepare(source)
    if (!prepared) {
      resolve(EMPTY_RESULT("代码块为空（剥掉提示符后没有可执行的命令）"))
      return null
    }
    const id = this._nextId++
    const token = crypto.randomBytes(8).toString("hex")
    const pending = { id, token, out: "", onChunk: opts.onChunk, resolve, timer: null }
    // 静默看门狗：timeout 是「无输出上限」而不是总预算——每收到输出就续期。
    // 持续产出的长任务（编译、日志、tail -f）不被误杀；真正挂死的请求
    // （read 等 stdin、死锁、无输出的远端卡死）照样被收走。
    const idleMs = Number(opts.timeout ?? 60000)
    const arm = () => {
      clearTimeout(pending.timer)
      pending.timer = setTimeout(() => {
        if (this._pending === pending) this._pending = null
        const partial = cap(pending.out, this._maxChars)
        this.destroy("timeout")
        resolve({
          ok: false, kind: "none",
          stdout: partial,
          text: [this._where, "超时"].filter(Boolean).join(" · "),
          error: `超时（>${Math.round(idleMs / 1000)}s 无输出），会话已终止，下次运行将重建`,
        })
      }, idleMs)
    }
    arm()
    pending.touch = arm
    this._pending = pending
    return this._requestLine(prepared, id, token)
  }

  _failPending(message) {
    const pending = this._pending
    if (!pending) return
    clearTimeout(pending.timer)
    this._pending = null
    const partial = cap(pending.out, this._maxChars)
    pending.resolve({
      ok: false, kind: "none", stdout: partial,
      text: [this._where, message].filter(Boolean).join(" · "),
      error: message + (partial.trim() ? `\n${tail(partial)}` : ""),
    })
  }

  /** 按进程树杀（Windows 上 child.kill() 杀不掉子孙，会假终止持管道）。 */
  _killTree(child) {
    if (process.platform === "win32" && child.pid) {
      try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }) } catch { /* gone */ }
    } else {
      try { child.kill() } catch { /* gone */ }
    }
  }
}

// ── 本地子会话：常驻 bash ────────────────────────────────────────────────

class LocalShellSub extends SessionBase {
  /** @param {{config: object, cwd: string, where: string}} opts */
  constructor({ config, cwd, where }) {
    super()
    this._config = config
    this._cwd = cwd
    this._where = where
    this._stripPrompts = config.STRIP_PROMPTS ?? true
    this._maxChars = Number(config.MAX_OUTPUT_CHARS ?? DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS
    this._child = null
    this._warmed = false
    this._scanner = new LineScanner(line => this._onLine(line))
  }

  get alive() {
    return !this._dead && (this._child === null || this._child.exitCode === null)
  }

  _ensureChild() {
    if (this._child) return this._child
    const spec = localShellSpec(this._config)
    if (spec.error) throw new Error(spec.error)
    // bash --noprofile --norc：不加载 profile/rc，老师与学生的会话起点一致。
    // 不带 -i：非交互 bash 照样从 stdin 逐行收命令，cd/env 跨请求持久。
    const distro = String(this._config.WSL_DISTRO ?? "").trim()
    const argv = spec.kind === "wsl"
      ? [...(distro ? ["-d", distro] : []), "--", "bash", "--noprofile", "--norc"]
      : ["--noprofile", "--norc"]
    const child = spawn(spec.exe, argv, { cwd: this._cwd || undefined, windowsHide: true })
    child.stdin.on("error", () => { /* EPIPE 由 close 统一处理 */ })
    const onData = chunk => this._scanner.feed(String(chunk), this._pending)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)   // 单窗口合流（与 ssh shell 通道同形）
    child.on("error", err => {
      this._child = null
      this._dead = true
      this._failPending(`无法启动 Shell 会话: ${err.message}`)
    })
    child.on("close", (code, signal) => {
      if (this._child === child) this._child = null
      if (!this._dead) {
        this._dead = true
        this._scanner.flush(this._pending)
        // 块里 exit N 走这里（终端语义）：把退出码如实带回，而不是只说"退出了"
        const detail = signal ? "被信号终止" : `bash 退出，退出码 ${code ?? 0}`
        this._failPending(`Shell 会话已终止（${detail}）`)
      }
    })
    this._child = child
    return child
  }

  _requestLine(prepared, id, token) {
    return inlineLine(prepared, id, token)
  }

  _request(source, opts, resolve) {
    try {
      const child = this._ensureChild()
      // warm 行先于请求行写入，stdin 顺序保证：扫描器在 READY 到来前吞掉一切首屏噪音
      if (!this._warmed) {
        this._warmed = true
        this._warming = true
        this._warmToken = crypto.randomBytes(8).toString("hex")
        child.stdin.write(`printf '__MDXREADY__ ${this._warmToken}\\n'\n`)
      }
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
    this._failPending(`Shell 会话已终止（${reason}）`)
    if (child) this._killTree(child)
  }
}

// ── 远端子会话：持久 ssh2 连接 + shell 通道 ─────────────────────────────

/**
 * 远端宿主噪音（node0/CentOS 7 实测）：shell 通道即使 pty:false 也以交互形态运行
 * ——每条喂入的命令被原样回显（可能被 readline 按宽度折断成多段），命令执行完还渲染
 * PS1 提示符（尾巴不带回车，会粘进下一块窗口的第一行）。回显行含协议文本
 * （eval/b64/哨兵），提示符行是宿主噪音——都不进用户窗口。
 *
 * CentOS 默认 PS1 自带颜色码，原先颜色码粘在行首会绕开 REMOTE_PROMPT_RE；
 * 现在 LineScanner 先剥 ANSI，这里按纯文本匹配即可。
 */
const REMOTE_ECHO_RE = /__MDXDONE__|__MDXREADY__|base64 -d|printf '%s' '/
const REMOTE_PROMPT_RE = /^(\([\w-]+\)\s*)?\[[^\]]+@[^\]]+\]\s*[$#]\s*$/

class RemoteShellSub extends SessionBase {
  /** @param {{target: object, config: object}} opts */
  constructor({ target, config }) {
    super()
    this._target = target
    this._config = config
    this._where = `远端 ${target.user}@${target.host}`
    this._stripPrompts = config.STRIP_PROMPTS ?? true
    this._maxChars = Number(config.MAX_OUTPUT_CHARS ?? DEFAULT_MAX_CHARS) || DEFAULT_MAX_CHARS
    this._conn = null
    this._stream = null
    this._scanner = new LineScanner(line => this._onLine(line))
  }

  get alive() {
    return !this._dead && this._conn !== null
  }

  /** 协议匹配之外，吞掉交互形态远端 shell 的回显行与 PS1 提示符行。 */
  _onLine(line) {
    if (super._onLine(line)) return true
    if (REMOTE_ECHO_RE.test(line)) return true
    return REMOTE_PROMPT_RE.test(line.trim())
  }

  async _ensureConn() {
    if (this._conn) return this._conn
    const ssh2 = loadSsh2()
    if (!ssh2) throw new Error("SSH 库未安装：请在 mdcode2run 目录下执行 `npm install ssh2`")
    const connectTimeout = Number(this._config.CONNECT_TIMEOUT ?? DEFAULT_CONNECT_TIMEOUT) || DEFAULT_CONNECT_TIMEOUT
    const conn = await connectRemote(ssh2, this._target, connectTimeout)
    // 持久连接的延迟 error 不能没人接（同 connectOnce 的教训）：标记死亡即可
    conn.on("close", () => this._markDead("SSH 连接已断开"))
    conn.on("error", err => this._markDead(`SSH 连接错误: ${err?.message ?? err}`))
    const stream = await new Promise((resolve, reject) => {
      // pty: false —— 无回显、无终端语义；登录 shell 从通道逐行收命令（POSIX sh 系）
      conn.shell({ pty: false }, (err, s) => (err ? reject(err) : resolve(s)))
    })
    stream.on("data", chunk => this._scanner.feed(String(chunk), this._pending))
    stream.on("close", () => this._markDead("远端 Shell 会话已关闭"))
    this._conn = conn
    this._stream = stream
    this._warmed = true
    this._warming = true
    this._warmToken = crypto.randomBytes(8).toString("hex")
    stream.write(`printf '__MDXREADY__ ${this._warmToken}\\n'\n`)
    return conn
  }

  _markDead(message) {
    if (this._dead) return
    this._dead = true
    try { this._stream?.end() } catch { /* gone */ }
    try { this._conn?.end() } catch { /* gone */ }
    this._scanner.flush(this._pending)
    this._failPending(message)
    this._conn = null
    this._stream = null
  }

  _requestLine(prepared, id, token) {
    // sudo 改写在远端仍然必要（非 root 登录没有 tty，一次性 runner 同款）
    const script = (this._config.SUDO_PASSWORD_FEED ?? true)
      ? sudoFeed(prepared, this._target.password, this._target.user)
      : prepared
    return inlineLine(script, id, token)
  }

  async _request(source, opts, resolve) {
    try {
      await this._ensureConn()
      const line = this._openWindow(source, opts, resolve)
      if (line == null) return
      this._stream.write(line)
    } catch (error) {
      // 建连失败不判死（连接没建起来不算会话死）：下次 eval 重试建连
      this._conn = null
      this._stream = null
      resolve(EMPTY_RESULT(error?.message ?? String(error)))
    }
  }

  destroy(reason = "destroy") {
    if (this._dead) return
    this._dead = true
    this._failPending(`远端 Shell 会话已终止（${reason}）`)
    try { this._stream?.end() } catch { /* gone */ }
    try { this._conn?.end() } catch { /* gone */ }
    this._conn = null
    this._stream = null
  }
}

// ── 门面：按目标分槽，混合本机/多远端互不串台 ───────────────────────────

/**
 * 造一个 shell 会话（sessionRun 的 factory 形状）。eval 按块解析目标路由到
 * local / user@host:port 的子会话；子会话死了下次 eval 重建该目标。
 * @param {{ config: object, frontMatter: object, docDir: string, workdir: string }} opts
 *   docDir = 本地子会话的 cwd（今天本机块跑在文档目录的语义）；workdir = 文档工作目录
 *   （file= 物化材料的家，docDir 缺席时兜底）。
 */
const createShellSession = ({ config, frontMatter, docDir, workdir }) => {
  const subs = new Map()
  let dead = false

  return {
    get alive() { return !dead },
    async eval(source, opts = {}) {
      if (dead) return EMPTY_RESULT("Shell 会话已终止")
      const target = resolveTarget({ raw: source, config, frontMatter })
      if (target.error) return EMPTY_RESULT(target.error)
      const key = target.mode === "remote"
        ? `${target.user}@${target.host}:${target.port}`
        : "local"
      let sub = subs.get(key)
      if (!sub || !sub.alive) {
        sub = target.mode === "remote"
          ? new RemoteShellSub({ target, config })
          : new LocalShellSub({ config, cwd: docDir || workdir, where: localShellSpec(config).label ?? "本机" })
        subs.set(key, sub)
      }
      return sub.eval(source, opts)
    },
    destroy(reason = "destroy") {
      if (dead) return
      dead = true
      for (const sub of subs.values()) {
        try { sub.destroy(reason) } catch { /* best effort */ }
      }
      subs.clear()
    },
  }
}

// 公共骨架导出：runners/powershell-session.js 复用（排队/窗口/哨兵/收尾同一套协议）
module.exports = {
  createShellSession, SessionBase, LineScanner,
  stripAnsi, REMOTE_ECHO_RE, REMOTE_PROMPT_RE,
  EMPTY_RESULT, cap, tail, DEFAULT_MAX_CHARS,
}
