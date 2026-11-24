"use strict"
/**
 * PowerShell 语言模块——```powershell / ```pwsh / ```ps1 块的执行策略。
 *
 * 执行原型与 shell 同形；但**不复用 shell 族**：围栏标注是作者对语言的声明，bash 与
 * PowerShell 的解析器/提示符/引号规则各是一套，塞进同一族共用 LOCAL_SHELL 会让同一篇
 * 讲义在不同机器的执行环境漂移。
 *
 * 2026-11-24 会话化（拍板：与 shell 同批，全局默认开）：有会话上下文走常驻 PowerShell
 * ——同文档的块共享变量与 cwd（runners/powershell-session.js，dot-source 协议）；
 * 没有会话上下文或显式关闸（config/fm 的 powershell.SESSION=false）退回一次性执行。
 * 边界不变：本机执行，不接远端 ssh；不接 job 原型（异步作业跑在 bash 侧）。
 */

const { runPowerShell, preparePScript, findPowerShell } = require("../runners/powershell")
const { createPowerShellSession, NOT_FOUND } = require("../runners/powershell-session")
const { SessionManager } = require("../sessions")
const { sessionRun } = require("../session-run")
const { frontMatterValue } = require("../front-matter")

/** 会话空闲回收：与 shell 会话同口径（状态静默丢失恼人，给宽一些）。 */
const PS_IDLE_MS = 30 * 60 * 1000

const create = ({ config = {} } = {}) => {
  // 常驻会话注册表：每引擎一份（key = 文档路径 + 语言族，跨文档互不串、同文档跨章共享）。
  const sessions = new SessionManager({ idleMs: PS_IDLE_MS })

  /** 会话闸：fm `code-exec.powershell.SESSION` > 引擎配置 powershell.SESSION > 默认开。 */
  const sessionEnabled = fm => {
    const declared = frontMatterValue(fm, "SESSION", "powershell")
    return !/^(false|off|no|0)$/i.test(String(declared ?? config.SESSION ?? ""))
  }

  return {
    family: "powershell",
    // 逐行执行能力（2026-11-24）：常驻 PowerShell 会话支持逐行追加、共享变量/cwd
    lineable: true,
    langs: (config.LANGS ?? ["powershell", "pwsh", "ps1"]).map(x => String(x).toLowerCase()),

    checkRuntime() {
      return findPowerShell(config) ? { ok: true } : { ok: false, message: NOT_FOUND }
    },

    runOpts: () => ({ timeout: config.TIMEOUT ?? 60000 }),

    run: async (source, opts = {}) => {
      const doc = opts.doc ?? {}
      const script = preparePScript(source, { stripPrompts: config.STRIP_PROMPTS ?? true })
      if (!script) {
        return { ok: false, kind: "none", stdout: "", text: "", error: "代码块为空（剥掉提示符后没有可执行的命令）" }
      }
      if (opts.meta?.job) {
        return { ok: false, kind: "none", stdout: "", text: "", error: "作业模式目前只支持 bash 族（```bash job）：PowerShell 块请去掉 job 标注按一次性执行" }
      }
      // 会话路径：一篇 md 一个 notebook，跨块共享变量与 cwd（SESSION=false 关闸走一次性）
      if (opts.session?.key && sessionEnabled(opts.doc?.fm ?? {})) {
        return sessionRun({
          manager: sessions,
          ctx: opts.session,
          create: workdir => createPowerShellSession({
            config,
            cwd: opts.session.docDir || doc.dir || "",
            workdir,
          }),
          source,
          opts,
        })
      }
      // 一次性执行（兼容路径，逐字保留）
      const result = await runPowerShell(script, {
        config,
        cwd: doc.dir || undefined,
        timeout: opts.timeout,
        onChunk: opts.onChunk,
      })
      return {
        ok: result.ok,
        kind: result.stdout ? "text" : "none",
        stdout: result.stdout,
        text: ["本机 PowerShell", `退出码 ${result.code}`, result.note].filter(Boolean).join(" · "),
        error: result.ok ? "" : (result.stderr || result.note || `退出码 ${result.code}`),
      }
    },

    /** ⟳ 销毁会话：下次运行重建（变量/cwd 归零）。 */
    resetSession: ctx => { if (ctx?.key) sessions.destroy(ctx.key, "manual") },
    dispose: () => sessions.destroyAll("dispose"),
  }
}

module.exports = { create }
