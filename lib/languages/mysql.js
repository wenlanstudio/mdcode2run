"use strict"
/**
 * MySQL 语言模块——```sql / ```mysql 块的执行策略。
 *
 * 有会话上下文走常驻数据库连接——同文档的块共享 USE、临时表与会话变量；setup
 * 引导、expect 断言、过期链、重放都在 sessionRun 编排（与 python/java 同形）。
 * 没有会话上下文（无文档路径，如 CLI 直跑）退回一次性 mysql CLI 批处理。
 *
 * 连接参数：front-matter `code-exec.mysql.*` 可覆盖 HOST / PORT / USER / DATABASE
 * （讲义自包含：这篇课连哪个库写在哪篇里）；**PASSWORD 例外**——秘密只放引擎配置，
 * 前言层无权携带。
 */
const fs = require("fs")
const { runQuery } = require("../runners/query")
const { createMysqlSession } = require("../runners/mysql-session")
const { SessionManager } = require("../sessions")
const { sessionRun } = require("../session-run")
const { frontMatterValue } = require("../front-matter")

const create = ({ config = {} } = {}) => {
  // 常驻会话注册表：每引擎一份（key = 文档路径 + 语言族，跨文档互不串、同文档跨章共享）。
  const sessions = new SessionManager()

  const connOpts = fm => {
    const fmv = key => frontMatterValue(fm, key, "mysql")
    return {
      timeout: config.TIMEOUT ?? 30000,
      clientPath: String(config.CLIENT ?? "").trim(),
      host: fmv("HOST") ?? String(config.HOST ?? "127.0.0.1"),
      port: fmv("PORT") ?? config.PORT ?? 3306,
      user: fmv("USER") ?? String(config.USER ?? "root"),
      password: config.PASSWORD ?? "",
      database: fmv("DATABASE") ?? String(config.DATABASE ?? ""),
      charset: String(config.CHARSET ?? "utf8mb4"),
    }
  }

  return {
    family: "mysql",
    langs: (config.LANGS ?? ["sql", "mysql"]).map(x => String(x).toLowerCase()),

    checkRuntime(ctx) {
      const clientPath = String(config.CLIENT ?? "").trim()
      if (clientPath && !fs.existsSync(clientPath)) {
        return { ok: false, message: `找不到 SQL 客户端：${clientPath}（请在引擎配置 mysql.CLIENT 修正）` }
      }
      return { ok: true }
    },

    runOpts(ctx) {
      return connOpts(ctx?.doc?.fm ?? {})
    },

    run: async (source, opts = {}) => {
      const fm = opts.doc?.fm ?? {}
      if (opts.session?.key) {
        return sessionRun({
          manager: sessions,
          ctx: opts.session,
          create: workdir => createMysqlSession({
            ...connOpts(fm),
            workdir,
            docDir: opts.doc?.dir ?? "",
          }),
          source,
          opts,
        })
      }
      return runQuery({ client: "mysql", sql: source }, connOpts(fm))
    },

    /** ⟳ 销毁会话：下次运行重建连接，USE / 临时表 / 会话变量归零。 */
    resetSession: ctx => { if (ctx?.key) sessions.destroy(ctx.key, "manual") },
    dispose: () => sessions.destroyAll("dispose"),
  }
}

module.exports = { create }
