"use strict"
/**
 * PowerShell 语言模块——```powershell / ```pwsh / ```ps1 块的执行策略。
 *
 * 执行原型 = exec（一次性，跑完即断），与 shell 同形；但**不复用 shell 族**：
 * 围栏标注是作者对语言的声明，bash 与 PowerShell 的解析器/提示符/引号规则各是
 * 一套，塞进同一族共用 LOCAL_SHELL 会让同一篇讲义在不同机器的执行环境漂移。
 *
 * 边界：本机执行，不接远端 ssh（tunnel 原型归 shell），不接 job 原型（异步作业
 * 跑在 bash 侧）。章会话上下文在这里只贡献工作目录（file= 物化的材料在那里）。
 */

const { runPowerShell, preparePScript, findPowerShell } = require("../runners/powershell")

const NOT_FOUND = "未找到 PowerShell：请安装 PowerShell 7（pwsh）或启用 Windows PowerShell，或在引擎配置 powershell.EXE 指向可执行文件"

const create = ({ config = {} } = {}) => ({
  family: "powershell",
  langs: (config.LANGS ?? ["powershell", "pwsh", "ps1"]).map(x => String(x).toLowerCase()),

  checkRuntime() {
    return findPowerShell(config) ? { ok: true } : { ok: false, message: NOT_FOUND }
  },

  runOpts: () => ({}),

  run: async (source, opts = {}) => {
    const doc = opts.doc ?? {}
    const script = preparePScript(source, { stripPrompts: config.STRIP_PROMPTS ?? true })
    if (!script) {
      return { ok: false, kind: "none", stdout: "", text: "", error: "代码块为空（剥掉提示符后没有可执行的命令）" }
    }
    if (opts.meta?.job) {
      return { ok: false, kind: "none", stdout: "", text: "", error: "作业模式目前只支持 bash 族（```bash job）：PowerShell 块请去掉 job 标注按一次性执行" }
    }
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

  // PowerShell 一次一族，无常驻会话；接口留空保持各族同构
  resetSession: () => {},
  dispose: () => {},
})

module.exports = { create }
