/**
 * Hive 常驻会话验收——`node hive-session.test.js`。
 * 不连真实 HS2：结果归一、协议号、会话生命周期用夹具过；
 * 真实连接靠文览里跑讲义时验证（引擎配置 hive.HOST/PORT）。
 */
const assert = require("assert")
const { normalizeHiveResult, createHiveSession, protocolValue } = require("../lib/runners/hive-session")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

t("SELECT 行对象 → 结构化行列，并同步进 stdout 供 expect= 核对", () => {
  const r = normalizeHiveResult([{ one: 1, status: "ok" }], null)
  assert.equal(r.ok, true)
  assert.equal(r.kind, "table")
  assert.deepEqual(r.rows.columns, ["one", "status"])
  assert.deepEqual(r.rows.cells, [["1", "ok"]])
  assert.ok(r.stdout.includes("ok"))
})

t("零行 SELECT：列名从 schema 取，行为空", () => {
  const op = { getSchema: () => ({ columns: [
    { columnName: "a.b", position: 2 },
    { columnName: "one", position: 1 },
  ] }) }
  const r = normalizeHiveResult([], op)
  assert.equal(r.kind, "table")
  assert.deepEqual(r.rows.columns, ["one", "b"])
  assert.deepEqual(r.rows.cells, [])
})

t("NULL / 对象值按 beeline 语义转文本", () => {
  const r = normalizeHiveResult([{ a: null, b: { x: 1 } }], null)
  assert.deepEqual(r.rows.cells, [["NULL", '{"x":1}']])
})

t("协议号：V10 默认，V8 可取到", () => {
  assert.ok(Number.isFinite(protocolValue("V10")))
  assert.notEqual(protocolValue("V8"), protocolValue("V10"))
})

t("会话生命周期：创建即活，destroy 后退场", () => {
  const session = createHiveSession({})
  assert.equal(session.alive, true)
  session.destroy()
  assert.equal(session.alive, false)
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(failures.length ? 1 : 0)
