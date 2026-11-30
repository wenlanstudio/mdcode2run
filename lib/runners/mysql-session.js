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
 *
 * 断连自愈（2026-11-28）：mysql2 的连接对象没有 destroyed 标志——网络层死亡走
 * _handleFatalError 换掉 addCommand，此后所有命令都报 "Can't add new command when
 * connection is in closed state"，对象本身却永远"活着"，判活查属性是死代码，死连接
 * 会被永久复用。现在两条路标记连接死亡：① 空闲期 'error' 事件弃连；② query 抛连接
 * 级死亡（err.fatal / closed state）。死亡后下次 eval 的结果带 restate——服务端状态
 * （USE/临时表/引导块建的表）随旧连接一起丢失，sessionRun 作废引导签名、重跑引导块
 * （幂等约定）后单次重试当前块。首连失败（ECONNREFUSED 等）如实上报，不重试。
 */
const fs = require("fs")
const path = require("path")
// mysql2 惰性加载：装配环境缺依赖时只废 mysql 会话（跑块时报可行动的错误），
// 不再炸整个启动——v1.3.0 装机即崩的直接根因。hive-session 同款、ssh2 软依赖先例。
let mysql = null
let mysqlUnavailable = null
try {
  mysql = require("mysql2/promise")
} catch (error) {
  mysqlUnavailable = error
}
const mysqlReady = () => {
  if (!mysql) {
    throw new Error(
      `mysql2 依赖缺失（${mysqlUnavailable?.message ?? "加载失败"}）——该环境不支持 mysql 常驻会话`
    )
  }
}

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
  /** 连接死后置位：下一次 eval 的结果带 restate，sessionRun 据此作废引导签名并按需重跑。 */
  let connLost = false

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

  /** 弃用当前连接（error 事件 / query 级死亡共用入口）；下次 eval 自动重建。 */
  const dropConn = () => {
    conn = null
    connPromise = null
  }

  const getConn = () => {
    mysqlReady()
    // mysql2 的连接对象没有 destroyed 标志（网络层死亡不置任何标志，见文件头），
    // 判活不查对象属性——靠 error 事件弃连 + runOne 捕获连接级死亡，这里只认自己维护的 conn。
    if (conn) return Promise.resolve(conn)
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
      }).then(c => {
        if (destroyed) {   // 建连期间会话被销毁：立刻退场，不许死会话复活
          try { c.destroy() } catch { /* 断开失败不碍退场 */ }
          connPromise = null
          throw new Error("会话已销毁")
        }
        // 空闲期断连（服务端重启 / VM 挂起 / NAT 断开）：mysql2 对连接发 'error'，
        // 之后所有命令都报 closed state——收到即弃连并标记状态丢失。
        c.on("error", () => {
          connLost = true
          if (conn === c) dropConn()
        })
        // mysql2 的 serverEncoding 取自握手问候包（服务器默认字符集）——node0 的
        // MySQL 5.7 默认 latin1，而 LOCAL INFILE 的文件名回包按
        // character_set_filesystem=binary 原样回传 utf8 字节，按 latin1 解码就成
        // 乱码路径（fs ENOENT）。本连接显式指定了 charset=utf8mb4，握手后所有包
        // 都是 utf8——把编码纠正过来。
        if (c.connection) c.connection.serverEncoding = "utf8"
        conn = c
        return c
      }).catch(e => { connPromise = null; throw e })
    }
    return connPromise
  }

  /** mysql2 对连接级死亡打 fatal 标（_handleFatalError / _addCommandClosedState 都置
      err.fatal）；SQL 报错与 query 超时（PROTOCOL_SEQUENCE_TIMEOUT）不带 fatal——连接还活着。 */
  const isConnDeath = error =>
    Boolean(error) && (error.fatal === true || /closed state/i.test(String(error?.message)))

  const runOne = async (source, opts = {}) => {
    if (!String(source ?? "").trim()) {
      return { ok: true, kind: "none", stdout: "", text: "", error: "" }
    }
    let c
    try {
      c = await getConn()
    } catch (error) {
      // 首连失败（ECONNREFUSED / ETIMEDOUT / 鉴权）如实上报——不重试，别把真故障变成静默重连。
      return { ok: false, kind: "none", stdout: "", text: "", error: error?.message ?? String(error) }
    }
    let result
    try {
      const [raw, fields] = await c.query({
        sql: String(source),
        timeout: Number(opts.timeout ?? timeout ?? 30000),
      })
      result = normalizeMysqlResults(raw, fields)
      if (result.text) opts.onChunk?.({ stream: "stdout", text: result.text })
    } catch (error) {
      if (isConnDeath(error)) {
        // 连接死了：弃连并报 restate——服务端状态（USE/临时表/引导块建的表）随旧
        // 连接一起丢失，由 sessionRun 重跑引导块恢复，再单次重试当前块。
        connLost = true
        dropConn()
        return {
          ok: false,
          kind: "none",
          stdout: "",
          text: "",
          error: error?.message ?? String(error),
          restate: true,
          restateNote: "（MySQL 连接曾断开——已自动重连并重跑引导块恢复状态）",
        }
      }
      result = { ok: false, kind: "none", stdout: "", text: "", error: error?.message ?? String(error) }
    }
    // 跑在断连后重建的连接上（本块或上一块断过）：结果带 restate 让 sessionRun
    // 作废引导签名，下一块先重跑引导块再跑。
    if (connLost) {
      connLost = false
      result.restate = true
    }
    return result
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
