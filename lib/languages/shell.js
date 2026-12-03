"use strict"
/**
 * Shell 语言模块——```bash / ```sh / ```shell 块的执行策略。
 *
 * 2026-11-24 会话化（拍板：全局默认开）：有会话上下文走常驻 shell——同文档的块共享
 * cwd 与环境变量（教程讲义的终端流水账：cd 相对路径、前块为后块铺路），setup 引导、
 * 过期链、重放都在 sessionRun 编排；远端块走持久 ssh 通道，按目标分槽互不串台
 * （runners/shell-session.js）。没有会话上下文（无文档路径）或显式关闸
 * （config/fm 的 shell.SESSION=false，存量讲义逃生口）退回一次性执行。
 *
 * **一次性（非交互）的原有语义保留**：job 块仍走 startJob（作业有独立生命周期，
 * 不进会话）；兼容路径逐字不动。会话族的身份键 = 文档 × 语言族（index.js ctxOf），
 * 一篇 md 一个 notebook。
 *
 * 纯 Node：不依赖 DOM。
 */

const { runShell, prepareScript, resolveTarget, parseFrontMatter, findLocalShell } = require("../runners/shell")
const { startJob } = require("../runners/job")
const { createShellSession } = require("../runners/shell-session")
const { SessionManager } = require("../sessions")
const { sessionRun, chapterWorkdir } = require("../session-run")
const { frontMatterValue } = require("../front-matter")
const { metaTimeoutMs } = require("../fences")

/** 会话空闲回收：shell 状态（cd/env）的静默丢失比解释器命名空间更恼人，给宽一些。 */
const SHELL_IDLE_MS = 30 * 60 * 1000

const create = ({ config = {} } = {}) => {
  // 常驻会话注册表：每引擎一份（key = 文档路径 + 语言族，跨文档互不串、同文档跨章共享）。
  const sessions = new SessionManager({ idleMs: SHELL_IDLE_MS })

  /** 会话闸：fm `code-exec.shell.SESSION` > 引擎配置 shell.SESSION > 默认开。 */
  const sessionEnabled = fm => {
    const declared = frontMatterValue(fm, "SESSION", "shell")
    return !/^(false|off|no|0)$/i.test(String(declared ?? config.SESSION ?? ""))
  }

  return {
    family: "shell",
    // 逐行执行能力（2026-11-24）：常驻 shell 会话支持逐行追加、共享 cwd/env
    // ——放映态老师逐行讲解时按 Enter 逐行执行（终端式教学）。
    lineable: true,
    langs: (config.LANGS ?? ["bash", "sh", "shell"]).map(x => String(x).toLowerCase()),

    checkRuntime() {
      const mode = String(config.MODE ?? "auto").toLowerCase()
      const host = String(config.HOST ?? "").trim()
      if (mode === "remote") return { ok: true }   // 连不上的具体原因留给执行时报错
      if (findLocalShell(config)) return { ok: true }
      if (mode === "local" || !host) {
        return { ok: false, message: "未找到 bash：请安装 Git Bash / 启用 WSL，或在引擎配置 shell.LOCAL_SHELL 指向 bash.exe" }
      }
      return { ok: true }   // auto + 配了 HOST：可以走远端
    },

    runOpts: () => ({ timeout: config.TIMEOUT ?? 60000 }),

    run: async (source, opts = {}) => {
      const doc = opts.doc ?? {}
      const script = prepareScript(source, { stripPrompts: config.STRIP_PROMPTS ?? true })
      if (!script) {
        return { ok: false, kind: "none", stdout: "", text: "", error: "代码块为空（剥掉提示符后没有可执行的命令）" }
      }
      const frontMatter = parseFrontMatter(doc.md ?? "")
      // job 模式（```bash job）：异步启动本机长任务，立即返回句柄——日志持续外发，
      // 终止按钮是消费者的 UI 事。作业跑在章工作目录（file= 物化的材料就在那里）；
      // 远端作业是 tunnel×job 的合流，杀 ssh 连接是假终止，v1 不做、如实报错。
      // 作业不进会话：作业有自己的生命周期（attachJob），会话代管是假终止。
      if (opts.meta?.job) {
        const target = resolveTarget({ raw: source, config, frontMatter })
        if (target.mode === "remote") {
          return { ok: false, kind: "none", stdout: "", text: "", error: "作业模式暂只支持本机执行——远端作业请去掉 job 标注按一次性执行（终止远端进程是假终止）" }
        }
        const workdir = opts.session?.workdirKey ? chapterWorkdir(opts.session.workdirKey) : doc.dir
        return startJob({ script, config, cwd: workdir, onLog: opts.onChunk })
      }
      // 会话路径：一篇 md 一个 notebook，跨块共享 cwd/env（SESSION=false 关闸走一次性）
      if (opts.session?.key && sessionEnabled(frontMatter)) {
        return sessionRun({
          manager: sessions,
          ctx: opts.session,
          create: workdir => createShellSession({
            config,
            frontMatter,
            docDir: opts.session.docDir || doc.dir || "",
            workdir,
          }),
          source,
          opts,
        })
      }
      // 一次性执行（兼容路径，逐字保留）：本地 bash -c 或远端 ssh exec，跑完即断
      const target = resolveTarget({ raw: source, config, frontMatter })
      const where = target.mode === "remote" ? `远端 ${target.user}@${target.host}` : "本机"
      let result
      try {
        result = await runShell(script, {
          target,
          config,
          cwd: doc.dir || undefined,
          onChunk: opts.onChunk,
          timeoutMs: metaTimeoutMs(opts.meta),   // 块级 timeout= 收窄一次性进程上限
        })
      } catch (error) {
        // 远端连不上 / 握手超时是预期内的用户错误，必须作为一次执行失败返回，
        // 不能让它冒泡成 unhandledRejection——宿主（文览）会把它当成主进程崩溃，
        // 弹「意外的主进程错误」并中断整个执行链。
        const detail = error?.message ?? String(error)
        return {
          ok: false,
          kind: "none",
          stdout: "",
          text: `${where} · 执行失败`,
          error: detail,
        }
      }
      return {
        ok: result.ok,
        kind: result.stdout ? "text" : "none",
        stdout: result.stdout,
        text: [where, `退出码 ${result.code}`, result.note].filter(Boolean).join(" · "),
        error: result.ok ? "" : (result.stderr || result.note || `退出码 ${result.code}`),
      }
    },

    /** ⟳ 销毁会话：下次运行重建（cd/env 归零，本地回到文档目录）。 */
    resetSession: ctx => { if (ctx?.key) sessions.destroy(ctx.key, "manual") },
    dispose: () => sessions.destroyAll("dispose"),
  }
}

module.exports = { create }
