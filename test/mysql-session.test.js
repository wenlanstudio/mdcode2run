/**
 * MySQL 会话验收——`node mysql-session.test.js`。
 * 不连真实数据库：结果归一、CLI 参数下发、会话生命周期用夹具过；
 * 真实连接由 query.test.js 的 MDX_MYSQL_HOST 门控覆盖。
 */
const assert = require("assert")
const { normalizeMysqlResults, createMysqlSession } = require("../lib/runners/mysql-session")
const { mysqlArgs } = require("../lib/runners/query")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

const fields = [{ name: "answer" }, { name: "memo" }]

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

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(failures.length ? 1 : 0)
