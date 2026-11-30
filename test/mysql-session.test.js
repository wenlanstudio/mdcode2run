/**
 * MySQL 会话验收——`node mysql-session.test.js`。
 * 不连真实数据库：结果归一、CLI 参数下发、会话生命周期、断连自愈全部用 mysql2 打桩过；
 * 真实连接由 query.test.js 的 MDX_MYSQL_HOST 门控覆盖。
 */
const assert = require("assert")
const { EventEmitter } = require("events")
const { normalizeMysqlResults, createMysqlSession } = require("../lib/runners/mysql-session")
const { mysqlArgs } = require("../lib/runners/query")

let passed = 0
const failures = []
const jobs = []
const t = (name, fn) => jobs.push(async () => {
  try { await fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
})

const fields = [{ name: "answer" }, { name: "memo" }]

// —— mysql2/promise 打桩：createConnection 可控、可记录（mysql-session 持有的是同一模块对象）——
const mysql2 = require("mysql2/promise")
const created = []          // 每次建连产出的假连接
let connImpls = []          // 每条连接的 query 实现（先进先出）
let createImpl = null       // 特殊场景（建连挂起/失败）临时接管

const makeConn = queryImpl => {
  const c = new EventEmitter()
  c.query = queryImpl
  c.destroy = () => {}
  return c
}
mysql2.createConnection = async () => {
  if (createImpl) return createImpl()
  const c = makeConn(connImpls.shift())
  created.push(c)
  return c
}
const queueConn = impl => { connImpls.push(impl) }
const resetStubs = () => { created.length = 0; connImpls = []; createImpl = null }

const okRows = answer => async () => [[{ answer }], [{ name: "answer" }]]
/** 连接级死亡：mysql2 对网络层错误打 fatal 标（_handleFatalError/_addCommandClosedState）。 */
const connDeath = message => async () => {
  const e = new Error(message)
  e.fatal = true
  throw e
}

t("单条 SELECT：行对象 + 字段描述 → 结构化行列", () => {
  const r = normalizeMysqlResults([[{ answer: 42, memo: "x" }]], [fields])
  assert.equal(r.ok, true)
  assert.equal(r.kind, "table")
  assert.deepEqual(r.rows.columns, ["answer", "memo"])
  assert.deepEqual(r.rows.cells, [["42", "x"]])
  assert.ok(r.stdout.includes("42"), "expect= 只查 stdout+text，表格必须同步进 stdout")
})

t("SELECT 零行：列仍在，行为空", () => {
  const r = normalizeMysqlResults([], [fields])
  assert.equal(r.kind, "table")
  assert.deepEqual(r.rows.columns, ["answer", "memo"])
  assert.deepEqual(r.rows.cells, [])
})

t("NULL 与对象值按 CLI 语义转文本", () => {
  const r = normalizeMysqlResults([[{ answer: null, memo: { a: 1 } }]], [fields])
  assert.deepEqual(r.rows.cells, [["NULL", '{"a":1}']])
})

t("多语句：SELECT 作主结果，DDL 摘要进 text", () => {
  const r = normalizeMysqlResults(
    [[{ answer: 42 }], { affectedRows: 3 }],
    [[{ name: "answer" }], undefined]
  )
  assert.equal(r.kind, "table")
  assert.deepEqual(r.rows.cells, [["42"]])
  assert.match(r.text, /3 row\(s\) affected/)
})

t("纯 DDL：无 rows，返回文本摘要", () => {
  const r = normalizeMysqlResults([{ affectedRows: 1 }, { affectedRows: 0 }], [])
  assert.equal(r.kind, "text")
  assert.deepEqual(r.rows, undefined)
  assert.match(r.text, /Query OK/)
})

t("mysql CLI 参数带 --execute：SQL 真正下发", () => {
  const argv = mysqlArgs(
    { host: "node0", port: 3306, user: "root", password: "", database: "shop_oltp", charset: "utf8mb4" },
    "SELECT 40+2 AS answer;"
  )
  assert.ok(argv.includes("--execute"), argv.join(" "))
  assert.ok(argv.includes("SELECT 40+2 AS answer;"), argv.join(" "))
})

t("会话生命周期：创建即活，destroy 后退场", () => {
  const session = createMysqlSession({})
  assert.equal(session.alive, true)
  session.destroy()
  assert.equal(session.alive, false)
})

// ---------- 断连自愈（2026-11-28）：mysql2 无 destroyed 标志，死连接曾被永久复用 ----------

t("死连接复用：closed-state → 弃连失败并报 restate，下次 eval 新建连接", async () => {
  resetStubs()
  queueConn(connDeath("Can't add new command when connection is in closed state"))
  queueConn(okRows("1"))
  const s = createMysqlSession({})
  const r1 = await s.eval("SELECT 1 AS answer")
  assert.equal(r1.ok, false)
  assert.match(r1.error, /closed state/)
  assert.equal(r1.restate, true, "应报 restate 让 sessionRun 重跑引导块恢复服务端状态")
  assert.match(r1.restateNote, /MySQL 连接曾断开/)
  const r2 = await s.eval("SELECT 1 AS answer")
  assert.equal(r2.ok, true, r2.error)
  assert.equal(r2.restate, true, "跑在断连后重建的连接上：引导签名应作废")
  assert.equal(created.length, 2, "死连接已弃，第二次 eval 建了新连接")
  const r3 = await s.eval("SELECT 1 AS answer")
  assert.equal(r3.ok, true)
  assert.equal(r3.restate, undefined, "标记已消费，不再重复报")
  assert.equal(created.length, 2, "连接存活，不再新建")
})

t("在途断网（err.fatal）→ 同样弃连报 restate", async () => {
  resetStubs()
  queueConn(connDeath("Connection lost: ECONNRESET"))
  queueConn(okRows("1"))
  const s = createMysqlSession({})
  const r1 = await s.eval("SELECT 1 AS answer")
  assert.equal(r1.ok, false)
  assert.equal(r1.restate, true)
  const r2 = await s.eval("SELECT 1 AS answer")
  assert.equal(r2.ok, true, r2.error)
  assert.equal(r2.restate, true)
  assert.equal(created.length, 2)
})

t("普通 SQL 报错：不弃连、不报 restate", async () => {
  resetStubs()
  let calls = 0
  queueConn(async () => {
    calls += 1
    if (calls === 1) throw new Error("ER_BAD_FIELD_ERROR: Unknown column 'x'")
    return [[{ answer: "1" }], [{ name: "answer" }]]
  })
  const s = createMysqlSession({})
  const r1 = await s.eval("SELECT x AS answer")
  assert.equal(r1.ok, false)
  assert.equal(r1.restate, undefined)
  const r2 = await s.eval("SELECT 1 AS answer")
  assert.equal(r2.ok, true, r2.error)
  assert.equal(r2.restate, undefined)
  assert.equal(created.length, 1, "连接还活着，复用不重建")
})

t("query 超时（PROTOCOL_SEQUENCE_TIMEOUT，非 fatal）：连接还活着，不报 restate", async () => {
  resetStubs()
  let calls = 0
  queueConn(async () => {
    calls += 1
    if (calls === 1) throw new Error("Query inactivity timeout")
    return [[{ answer: "1" }], [{ name: "answer" }]]
  })
  const s = createMysqlSession({})
  const r1 = await s.eval("SELECT SLEEP(60) AS answer")
  assert.equal(r1.ok, false)
  assert.equal(r1.restate, undefined)
  const r2 = await s.eval("SELECT 1 AS answer")
  assert.equal(r2.ok, true, r2.error)
  assert.equal(created.length, 1)
})

t("空闲期断连：'error' 事件弃连，下一块自愈并报 restate", async () => {
  resetStubs()
  queueConn(okRows("1"))
  queueConn(okRows("2"))
  const s = createMysqlSession({})
  const r1 = await s.eval("SELECT 1 AS answer")
  assert.equal(r1.ok, true)
  assert.equal(r1.restate, undefined)
  created[0].emit("error", Object.assign(new Error("Connection lost"), { fatal: true }))
  const r2 = await s.eval("SELECT 2 AS answer")
  assert.equal(r2.ok, true, r2.error)
  assert.equal(r2.restate, true, "断连后的块要作废引导签名")
  assert.equal(created.length, 2, "error 事件已弃连，本块用了新连接")
})

t("首连失败（ECONNREFUSED）如实上报，不静默重试", async () => {
  resetStubs()
  let attempts = 0
  createImpl = async () => {
    attempts += 1
    const e = new Error("connect ECONNREFUSED 127.0.0.1:3306")
    e.code = "ECONNREFUSED"
    throw e
  }
  const s = createMysqlSession({})
  const r = await s.eval("SELECT 1 AS answer")
  assert.equal(r.ok, false)
  assert.match(r.error, /ECONNREFUSED/)
  assert.equal(r.restate, undefined)
  assert.equal(attempts, 1, "首连失败不重试——真故障不该被吞成静默重连")
  const r2 = await s.eval("SELECT 1 AS answer")
  assert.equal(r2.ok, false)
  assert.equal(attempts, 2, "失败不缓存，下次 eval 再试连接")
})

t("建连期间会话被销毁：不复活，半路连接立刻退场", async () => {
  resetStubs()
  let gate
  const pendingConn = makeConn(okRows("1"))
  let destroyCalls = 0
  pendingConn.destroy = () => { destroyCalls += 1 }
  createImpl = () => new Promise(resolve => { gate = resolve })
  const s = createMysqlSession({})
  const pending = s.eval("SELECT 1 AS answer")
  await new Promise(r => setTimeout(r, 0))   // 让 getConn 先把 createConnection 挂起
  s.destroy()
  assert.equal(s.alive, false)
  gate(pendingConn)
  const r = await pending
  assert.equal(r.ok, false)
  assert.match(r.error, /会话已销毁/)
  assert.equal(destroyCalls, 1, "半路的连接要关掉")
})

;(async () => {
  for (const job of jobs) await job()
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
