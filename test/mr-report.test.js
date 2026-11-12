"use strict"
/**
 * RunReport 契约验收（M0，docs/MR-EXECUTOR.md §4.3）——零依赖，`node mr-report.test.js`。
 * 核心不变量：只报事实不算分（形状里没有计分位）；失败返回报告不抛（stage 落点）。
 */
const assert = require("assert")
const { normalizeJobSpec } = require("../lib/mr/spec")
const { REPORT_STAGES, emptyReport, addDiagnostic, failAt, addAssert } = require("../lib/mr/report")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

const SPEC = normalizeJobSpec({
  id: "wc", job: { name: "WordCount", types: { "map-out": "Text, IntWritable", out: "Text, IntWritable" }, input: "d.txt", output: "out/" },
  sources: [{ role: "map", code: "x" }],
})

t("emptyReport：键集合精确（§4.3），ok:true + stage done，无计分位", () => {
  const r = emptyReport(SPEC.spec)
  assert.deepEqual(Object.keys(r), ["specVersion", "id", "scaffold", "mode", "ok", "stage", "diagnostics", "asserts", "job", "artifacts"])
  assert.equal(r.ok, true)
  assert.equal(r.stage, "done")
  assert.equal(r.id, "wc")
  assert.equal(r.scaffold, "body")
  assert.equal(r.job, null)
  assert.ok(!("score" in r))
  assert.ok(!JSON.stringify(r).includes("score"))
})

t("failAt：ok=false + stage 落点 + 附带诊断；stage 枚举即七阶段", () => {
  const r = failAt(emptyReport(SPEC.spec), "build", { kind: "compile", message: "cannot find symbol", file: "WordCountMapper.java", line: 13, studentLine: 2 })
  assert.equal(r.ok, false)
  assert.equal(r.stage, "build")
  assert.equal(r.diagnostics.length, 1)
  assert.equal(r.diagnostics[0].studentLine, 2)
  assert.deepEqual(REPORT_STAGES, ["spec", "collect", "scaffold", "validate", "build", "submit", "assert"])
  assert.throws(() => failAt(r, "javac"), /未知 stage/)   // stage 拼错是程序员错误
})

t("addDiagnostic：level 默认 error，可选字段缺省不出现（null 不进 JSON）", () => {
  const r = addDiagnostic(emptyReport(SPEC.spec), { kind: "shape", message: "缺 @Override" })
  assert.equal(r.diagnostics[0].level, "error")
  assert.ok(!("studentLine" in r.diagnostics[0]))
  addDiagnostic(r, { level: "warn", kind: "style", message: "建议复用类字段" })
  assert.deepEqual(r.diagnostics.map(d => d.level), ["error", "warn"])
})

t("失败后仍可记录断言与诊断——部分结果进报告供教学层展示", () => {
  const r = failAt(emptyReport(SPEC.spec), "assert", { kind: "stage", message: "提交失败" })
  addAssert(r, { kind: "check-file", passed: true, expected: "out/part-r-00000" })
  addAssert(r, { kind: "match-output", passed: false, expected: "hadoop 4", actual: "" })
  assert.equal(r.asserts.length, 2)
  assert.equal(r.asserts[1].passed, false)
  assert.equal(r.ok, false)
})

t("addAssert：expected/actual 可选；passed 强制布尔化", () => {
  const r = addAssert(emptyReport(SPEC.spec), { kind: "counter", passed: 1, actual: { MAP_OUTPUT_RECORDS: 3 } })
  assert.equal(r.asserts[0].passed, true)
  assert.ok(!("expected" in r.asserts[0]))
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(failures.length ? 1 : 0)
