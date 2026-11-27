"use strict"
/**
 * 常驻 MySQL 会话——query 原型的会话化实现。
 *
 * 与一次性 runQuery 的区别：一篇 md 一条常驻连接（SessionManager 按「文档路径#mysql」
 * 锚定），`USE`、临时表、会话变量跨块存活；setup 引导、expect 断言、过期链、重放
 * 全部由通用 sessionRun 编排，SQL 块本身只需提供 eval(source, {timeout, onChunk})。
 *
 * 执行走 mysql2 的常驻连接，不再每块 spawn 一个 mysql CLI。多语句脚本一次 query
 * 返回多个结果集，统一归一到引擎契约的 rows/text。LOAD DATA LOCAL INFILE 由
 * infileStreamFactory 提供流：相对路径先找文档工作目录，再找讲义所在目录。
 */
const fs = require("fs")
const path = require("path")
const mysql = require("mysql2/promise")

const MAX_ROWS = 2000

const cellText = value => {
  if (value === null || value === undefined) return "NULL"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

/** mysql2 多语句结果的三种形状：SELECT 行数组 / OkPacket / 两者混合的数组。 */
const looksLikeResultSetList = value =>
  Array.isArray(value) && value.length > 0 &&
  (Array.isArray(value[0]) || (value[0] && typeof value[0] === "object" &&
    ("affectedRows" in value[0] || "warningCount" in value[0])))

const normalizeMysqlResults = (raw, fields) => {
  const sets = looksLikeResultSetList(raw) ? raw : [raw]
  const fieldSets = Array.isArray(fields) && Array.isArray(fields[0]) ? fields : [fields]
  const tables = []
  const notes = []

  sets.forEach((set, index) => {
    const f = fieldSets[index]
    if (Array.isArray(set) && (set.length > 0 || Array.isArray(f))) {
      const columns = (Array.isArray(f) ? f : (set[0] ? Object.keys(set[0]) : []))
        .map(x => (x && x.name != null ? String(x.name) : String(x)))
      const cells = set.slice(0, MAX_ROWS).map(row => columns.map(c => cellText(row?.[c])))
      if (columns.length) tables.push({ columns, cells })
      else notes.push(`(${set.length} 行)`)
      return
    }
    if (set && typeof set === "object") {
      notes.push(typeof set.affectedRows === "number"
        ? `Query OK, ${set.affectedRows} row(s) affected`
        : "Query OK")
      return
    }
    if (set !== undefined && set !== null && String(set).trim()) notes.push(String(set))
  })

  const primary = tables[0] ?? null
  // 与一次性 runQuery 对齐：把表格也渲染成 TSV 进 stdout，expect= 只查输出面
  // （stdout + text），不查 rows；没有这一步，会话化后的 SELECT 断言会全部落空。
  const stdout = tables
    .map(t => [t.columns.join("\t"), ...t.cells.map(row => row.join("\t"))].join("\n"))
    .join("\n")
  const text = [
    ...(tables.length > 1 ? tables.slice(1).map(t => `[${t.columns.join(", ")}] ${t.cells.length} 行`) : []),
    ...notes,
  ].join("\n")
  return {
    ok: true,
    kind: primary ? "table" : (text.trim() ? "text" : "none"),
    ...(primary ? { rows: primary } : {}),
    stdout,
    text,
    error: "",
  }
}

const createMysqlSession = ({
  host = "127.0.0.1",
  port = 3306,
  user = "root",
  password = "",
  database = "",
  charset = "utf8mb4",
  timeout = 30000,
  workdir = "",
  docDir = "",
} = {}) => {
  let conn = null
  let connPromise = null
  let destroyed = false
  let queue = Promise.resolve()

  const resolveLocalFile = p => {
    const raw = String(p)
    if (path.isAbsolute(raw)) return raw
    const candidates = [
      path.resolve(workdir || ".", raw),
      path.resolve(docDir || ".", raw),
    ]
    return candidates.find(c => { try { return fs.existsSync(c) } catch { return false } })
      ?? candidates[candidates.length - 1]
  }

  const getConn = () => {
    if (conn && !conn.destroyed) return Promise.resolve(conn)
    if (!connPromise) {
      connPromise = mysql.createConnection({
        host: String(host),
        port: Number(port),
        user: String(user),
        password: String(password),
        database: String(database || "").trim() || undefined,
        charset,
        multipleStatements: true,
        connectTimeout: Math.min(Number(timeout) || 30000, 15000),
        infileStreamFactory: p => fs.createReadStream(resolveLocalFile(p)),
      }).then(c => { conn = c; return c }).catch(e => { connPromise = null; throw e })
    }
    return connPromise
  }

  const runOne = async (source, opts = {}) => {
    if (!String(source ?? "").trim()) {
      return { ok: true, kind: "none", stdout: "", text: "", error: "" }
    }
    try {
      const c = await getConn()
      const [raw, fields] = await c.query({
        sql: String(source),
        timeout: Number(opts.timeout ?? timeout ?? 30000),
      })
      const result = normalizeMysqlResults(raw, fields)
      if (result.text) opts.onChunk?.({ stream: "stdout", text: result.text })
      return result
    } catch (error) {
      return { ok: false, kind: "none", stdout: "", text: "", error: error?.message ?? String(error) }
    }
  }

  return {
    get alive() { return !destroyed },
    /** 同一连接上的请求串行：避免并发块把 USE / 会话变量互相踩掉。 */
    eval(source, opts = {}) {
      const job = queue.then(() => runOne(source, opts))
      queue = job.catch(() => {})
      return job
    },
    destroy() {
      destroyed = true
      connPromise = null
      if (conn) {
        try { conn.destroy() } catch { /* 断开失败不碍退场 */ }
        conn = null
      }
    },
  }
}

module.exports = { createMysqlSession, normalizeMysqlResults }
