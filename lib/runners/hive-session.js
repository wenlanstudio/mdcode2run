"use strict"
/**
 * 常驻 HiveServer2 会话——基于 hive-driver 的 Thrift 直连实现。
 *
 * 与 runners/hive.js（beeline 一次性）的本质区别：一篇 md 开一个 HiveSession，
 * `USE` / `SET` / 临时表跨块存活；setup 引导、expect 断言、过期链、重放全部由
 * 通用 sessionRun 编排。结果走 TCLIService 的 RowSet → JsonResult，天然结构化，
 * 不再解析 beeline 的 banner / 提示符 / tsv2 文本。
 *
 * 传输支持 binary TCP（默认）与 HTTP（需 HTTP_PATH）；认证支持 nosasl 与
 * plain/ldap（TCP/HTTP 各一版）。Kerberos 需要原生 kerberos 模块与 qop=auth，
 * 当前明确拒绝并给人话，不静默降级。
 */
// hive-driver 惰性加载：装配环境缺依赖时只废 hive 会话（跑块时报可行动的
// 错误），不再炸整个启动——v1.3.0 装机即崩（mysql2 同因）的教训。ssh2 的
// 软依赖先例同款。
let hive = null
let hiveUnavailable = null
let TCLIService = null
let TCLIService_types = null
try {
  hive = require("hive-driver")
  ;({ TCLIService, TCLIService_types } = hive.thrift)
} catch (error) {
  hiveUnavailable = error
}
const hiveReady = () => {
  if (!hive) {
    throw new Error(
      `hive-driver 依赖缺失（${hiveUnavailable?.message ?? "加载失败"}）——该环境不支持 hive 常驻会话`
    )
  }
}
const MAX_ROWS = 2000

const cellText = value => {
  if (value === null || value === undefined) return "NULL"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

/** 零行 SELECT 也要有列名：从 operation schema 取，按 position 排序。 */
const columnsOf = operation => {
  const schema = operation?.getSchema?.()
  if (!schema || !Array.isArray(schema.columns)) return []
  return [...schema.columns]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(c => String(c.columnName ?? "").split(".").pop())
    .filter(Boolean)
}

const normalizeHiveResult = (rows, operation) => {
  const list = Array.isArray(rows) ? rows : []
  const columns = list.length ? Object.keys(list[0]) : columnsOf(operation)
  const cells = list.slice(0, MAX_ROWS).map(row => columns.map(c => cellText(row?.[c])))
  // expect= 只查 stdout+text，表格必须同步渲染进 stdout（与 mysql-session 同口径）。
  const stdout = columns.length
    ? [columns.join("\t"), ...cells.map(row => row.join("\t"))].join("\n")
    : ""
  return {
    ok: true,
    kind: columns.length ? "table" : "none",
    ...(columns.length ? { rows: { columns, cells } } : {}),
    stdout,
    text: "",
    error: "",
  }
}

const protocolValue = name => {
  const versions = TCLIService_types?.TProtocolVersion ?? {}
  const normalized = String(name ?? "V10").replace(/^V/i, "").toUpperCase()
  return versions[`HIVE_CLI_SERVICE_PROTOCOL_V${normalized}`]
    ?? versions.HIVE_CLI_SERVICE_PROTOCOL_V10
}

const createHiveSession = ({
  host = "localhost",
  port = 10000,
  database = "default",
  user = "",
  password = "",
  auth = "",
  transport = "binary",
  httpPath = "",
  protocol = "V10",
  timeout = 30000,
} = {}) => {
  hiveReady()
  let client = null
  let session = null
  let connecting = null
  let destroyed = false
  let queue = Promise.resolve()
  let asyncError = ""
  const utils = new hive.HiveUtils(TCLIService_types)

  const connectionProvider = () => String(transport).toLowerCase() === "http"
    ? new hive.connections.HttpConnection()
    : new hive.connections.TcpConnection()

  const authProvider = () => {
    const mode = String(auth ?? "").trim().toLowerCase()
    const isHttp = String(transport).toLowerCase() === "http"
    if (!mode || mode === "none" || mode === "nosasl") return new hive.auth.NoSaslAuthentication()
    if (mode === "plain" || mode === "ldap") {
      return isHttp
        ? new hive.auth.PlainHttpAuthentication({ username: String(user), password: String(password) })
        : new hive.auth.PlainTcpAuthentication({ username: String(user), password: String(password) })
    }
    if (mode === "kerberos") {
      throw new Error("hive.AUTH=kerberos 暂未启用：需原生 kerberos 模块且 qop=auth；请先用 nosasl/plain")
    }
    throw new Error(`未知的 hive.AUTH：${auth}（可用 nosasl / plain / ldap）`)
  }

  const getSession = () => {
    if (session) return Promise.resolve(session)
    if (!connecting) {
      connecting = (async () => {
        const c = new hive.HiveClient(TCLIService, TCLIService_types)
        // connect() 在 TCP 被拒时也会 resolve，错误只走 'error' 事件；必须把事件
        // 变成可 race 的 Promise，否则 openSession 会挂在一条根本没连上的链路上。
        let failConnect = () => {}
        const errorGate = new Promise((_, reject) => { failConnect = reject })
        c.on("error", err => {
          asyncError = err?.message ?? String(err)
          failConnect(new Error(`HiveServer2 连接失败：${asyncError}`))
        })
        const options = { host: String(host), port: Number(port) }
        if (String(transport).toLowerCase() === "http") {
          options.options = { path: String(httpPath || "/hive2") }
        }
        await Promise.race([
          Promise.resolve(c.connect(options, connectionProvider(), authProvider())),
          errorGate,
        ])
        const s = await Promise.race([
          c.openSession({
            client_protocol: protocolValue(protocol),
            username: String(user).trim() || undefined,
            password: String(password) || undefined,
          }),
          errorGate,
        ])
        client = c
        session = s
        return s
      })().catch(e => { connecting = null; throw e })
    }
    return connecting
  }

  const runOne = async (source, opts = {}) => {
    if (!String(source ?? "").trim()) {
      return { ok: true, kind: "none", stdout: "", text: "", error: "" }
    }
    const ms = Number(opts.timeout ?? timeout ?? 30000)
    let operation = null
    let timerId = null
    let timedOut = false
    try {
      const s = await getSession()
      operation = await s.executeStatement(String(source), { runAsync: true })
      const work = (async () => {
        await utils.waitUntilReady(operation, false, () => {})
        await utils.fetchAll(operation)
        const rows = utils.getResult(operation).getValue()
        return normalizeHiveResult(rows, operation)
      })()
      const result = await Promise.race([
        work,
        new Promise((_, reject) => {
          timerId = setTimeout(() => {
            timedOut = true
            reject(new Error(`Hive 执行超时（${ms}ms）`))
          }, ms)
        }),
      ])
      if (result.stdout) opts.onChunk?.({ stream: "stdout", text: result.stdout })
      return result
    } catch (error) {
      if (timedOut && operation) {
        try { await operation.cancel() } catch { /* 取消失败不掩盖超时错误 */ }
      }
      const detail = error?.message ?? String(error)
      return {
        ok: false,
        kind: "none",
        stdout: "",
        text: "",
        error: asyncError && detail !== asyncError ? `${detail}（异步错误：${asyncError}）` : detail,
      }
    } finally {
      if (timerId) clearTimeout(timerId)
      if (operation) { try { await operation.close() } catch { /* 关闭失败不碍退场 */ } }
    }
  }

  return {
    get alive() { return !destroyed },
    /** 同一 HiveSession 上的请求串行：避免 USE / SET 互相踩。 */
    eval(source, opts = {}) {
      const job = queue.then(() => runOne(source, opts))
      queue = job.catch(() => {})
      return job
    },
    destroy() {
      destroyed = true
      connecting = null
      Promise.resolve().then(async () => {
        if (session) { try { await session.close() } catch { /* 断开失败不碍退场 */ } }
        try { client?.close?.() } catch { /* 同上 */ }
        session = null
        client = null
      })
    },
  }
}

module.exports = { createHiveSession, normalizeHiveResult, protocolValue }
