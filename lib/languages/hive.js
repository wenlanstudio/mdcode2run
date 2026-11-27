"use strict"
/**
 * Hive 语言模块——```hive / ```hql / ```hiveql / ```sparksql 块的执行策略。
 *
 * 有会话上下文且未走 SSH 时，走 hive-driver 的 HiveServer2 Thrift 常驻会话
 * （一篇 md 一个 session）：USE / SET / 临时表跨块存活，setup / expect / 重放
 * 由 sessionRun 编排。其余场景（无文档路径、CLI 直跑、或配置 hive.SSH_HOST）
 * 回退原有 beeline 一次性路径，保持存量讲义零迁移。
 *
 * 连接信息可由 front-matter `code-exec.hive.*` 覆盖 HOST / PORT / DATABASE /
 * USER / JDBC_URL；**PASSWORD 例外**——秘密只放引擎配置层，前言层无权携带。
 */
const fs = require("fs")
const { runHive } = require("../runners/hive")
const { runHiveSsh } = require("../runners/hive-ssh")
const { createHiveSession } = require("../runners/hive-session")
const { SessionManager } = require("../sessions")
const { sessionRun } = require("../session-run")
const { frontMatterValue } = require("../front-matter")

// 与 md2slides 的 HLJS_ALIASES 对齐（hive/hiveql/hql/sparksql 都按 SQL 高亮），
// 让任意一个围栏语言标记都能定位进本族；具体用哪个由作者约定。
const DEFAULT_LANGS = ["hive", "hql", "hiveql", "sparksql"]

const create = ({ config = {} } = {}) => {
  // 常驻会话注册表：每引擎一份（key = 文档路径 + 语言族，跨文档互不串、同文档跨章共享）。
  const sessions = new SessionManager()
  const sshHost = String(config.SSH_HOST ?? "").trim()
  const sessionEnabled = () => config.SESSION !== false && !sshHost

  const connOpts = fm => {
    const fmv = key => frontMatterValue(fm, key, "hive")
    return {
      timeout: config.TIMEOUT ?? 30000,
      clientPath: String(config.CLIENT ?? "").trim(),
      jdbcUrl: fmv("JDBC_URL") ?? String(config.JDBC_URL ?? "").trim(),
      host: fmv("HOST") ?? String(config.HOST ?? "localhost"),
      port: fmv("PORT") ?? config.PORT ?? 10000,
      database: fmv("DATABASE") ?? String(config.DATABASE ?? "default"),
      user: fmv("USER") ?? String(config.USER ?? "").trim(),
      password: config.PASSWORD ?? "",
      auth: String(config.AUTH ?? "").trim(),
      transport: String(config.TRANSPORT ?? "binary").trim(),
      httpPath: String(config.HTTP_PATH ?? "").trim(),
      protocol: String(config.PROTOCOL ?? "V10").trim(),
      sessionEnabled: sessionEnabled(),
      // SSH 通道（引擎层独占：讲义不能把查询指到任意主机）。SSH_HOST 是开关，
      // CLIENT 此时是**远端** beeline 路径，HOST/PORT 按远端 HS2 视角解释。
      sshHost,
      sshUser: String(config.SSH_USER ?? "").trim(),
      sshPort: config.SSH_PORT ?? "",
      sshBin: String(config.SSH_BIN ?? "ssh").trim(),
      sshOptions: Array.isArray(config.SSH_OPTIONS) ? config.SSH_OPTIONS : null,
    }
  }

  return {
    family: "hive",
    langs: (config.LANGS ?? DEFAULT_LANGS).map(x => String(x).toLowerCase()),

    /** 只做本地静态预检，不碰网络：会话模式不需要本机 beeline。 */
    checkRuntime(ctx) {
      const opts = connOpts(ctx?.doc?.fm ?? {})
      if (opts.sessionEnabled) {
        if (String(opts.auth).toLowerCase() === "kerberos") {
          return { ok: false, message: "hive.AUTH=kerberos 暂未启用：需原生 kerberos 模块且 qop=auth；请先用 nosasl/plain" }
        }
        return { ok: true }
      }
      if (!opts.sshHost && opts.clientPath && !fs.existsSync(opts.clientPath)) {
        return { ok: false, message: `找不到 beeline：${opts.clientPath}（请在引擎配置 hive.CLIENT 修正）` }
      }
      if (opts.sshHost && opts.sshBin !== "ssh" && !fs.existsSync(opts.sshBin)) {
        return { ok: false, message: `找不到 ssh 客户端：${opts.sshBin}（请修正 hive.SSH_BIN）` }
      }
      return { ok: true }
    },

    runOpts(ctx) {
      return connOpts(ctx?.doc?.fm ?? {})
    },

    run: async (source, opts = {}) => {
      if (opts.session?.key && opts.sessionEnabled) {
        return sessionRun({
          manager: sessions,
          ctx: opts.session,
          create: workdir => createHiveSession({ ...opts, workdir }),
          source,
          opts,
        })
      }
      return opts.sshHost
        ? runHiveSsh({ sql: source }, opts)
        : runHive({ sql: source }, opts)
    },

    /** ⟳ 销毁会话：下次运行重建 HiveSession，USE / SET / 临时表归零。 */
    resetSession: ctx => { if (ctx?.key) sessions.destroy(ctx.key, "manual") },
    dispose: () => sessions.destroyAll("dispose"),
  }
}

module.exports = { create }
