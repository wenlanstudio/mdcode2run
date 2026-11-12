"use strict"
/**
 * asserts（M4）验收——纯函数 + 临时目录，零 hadoop：`node mr-asserts.test.js`。
 * match-output（golden exact/sorted-lines）/ counter（阈值与缺失）/ check-file
 * （present/absent）/ static-rule（pattern 命中即不过）。只报事实不算分。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { runAsserts } = require("../lib/mr/asserts/index")
const { parseCounters } = require("../lib/mr/observe")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

;(async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-assert-"))
  fs.mkdirSync(path.join(workdir, "out", "wc"), { recursive: true })
  fs.writeFileSync(path.join(workdir, "out", "wc", "part-r-00000"), "b 2\r\na 3\r\nc 1\r\n")
  fs.writeFileSync(path.join(workdir, "src-ok.java"), "class Ok {}")
  const w = { files: { "A.java": { code: "class A { void f() { System.exit(0); } }" }, "B.java": { code: "class B {}" } } }
  const job = { counters: { "Map-Reduce Framework/MAP_INPUT_RECORDS": 9, MAP_INPUT_RECORDS: 9, "MAP_OUTPUT_RECORDS": 6 } }

  t("golden sorted-lines：行序无关 + CRLF 归一", () => {
    const spec = { golden: { path: "out/wc/part-r-00000", content: "a 3\nb 2\nc 1", compare: "sorted-lines" } }
    const [r] = runAsserts({ asserts: [{ kind: "match-output" }], golden: spec.golden }, { workdir, job, w })
    assert.strictEqual(r.passed, true)
  })

  t("golden exact：内容不一致 → 不过，actual 带产物原文", () => {
    const spec = { golden: { path: "out/wc/part-r-00000", content: "a 3\nb 2\nc 1", compare: "exact" } }
    const [r] = runAsserts({ asserts: [{ kind: "match-output" }], golden: spec.golden }, { workdir, job, w })
    assert.strictEqual(r.passed, false)
    assert.ok(r.actual.includes("b 2"))
  })

  t("golden：产物缺失 → 不过且人话", () => {
    const spec = { golden: { path: "out/wc/nope", content: "x" } }
    const [r] = runAsserts({ asserts: [{ kind: "match-output" }], golden: spec.golden }, { workdir, job, w })
    assert.strictEqual(r.passed, false)
    assert.ok(r.actual.includes("缺失"))
  })

  t("counter：gte 命中（裸名直查）/ eq 不符 / 缺失 → 不过", () => {
    const gte = runAsserts({ asserts: [{ kind: "counter", name: "MAP_INPUT_RECORDS", gte: 1 }] }, { workdir, job, w })
    assert.strictEqual(gte[0].passed, true)
    assert.strictEqual(gte[0].actual, "9")
    const eq = runAsserts({ asserts: [{ kind: "counter", name: "MAP_OUTPUT_RECORDS", eq: 99 }] }, { workdir, job, w })
    assert.strictEqual(eq[0].passed, false)
    assert.strictEqual(eq[0].actual, "6")
    const miss = runAsserts({ asserts: [{ kind: "counter", name: "NOPE", gte: 1 }] }, { workdir, job, w })
    assert.strictEqual(miss[0].passed, false)
    assert.ok(miss[0].actual.includes("缺失"))
  })

  t("check-file：present / absent 两个方向", () => {
    const p = runAsserts({ asserts: [{ kind: "check-file", path: "src-ok.java" }] }, { workdir, job, w })
    assert.strictEqual(p[0].passed, true)
    const a = runAsserts({ asserts: [{ kind: "check-file", path: "src-ok.java", mode: "absent" }] }, { workdir, job, w })
    assert.strictEqual(a[0].passed, false)
  })

  t("static-rule：pattern 命中源码 → 不过；无 pattern → 留判分层", () => {
    const hit = runAsserts({ asserts: [{ kind: "static-rule", rule: "forbid-system-exit", pattern: "System\\.exit" }] }, { workdir, job, w })
    assert.strictEqual(hit[0].passed, false)
    assert.ok(hit[0].actual.includes("A.java"))
    const none = runAsserts({ asserts: [{ kind: "static-rule", rule: "r" }] }, { workdir, job, w })
    assert.strictEqual(none[0].passed, true)
  })

  t("parseCounters：Counters 段内组头 + NAME=value，裸名别名；段外不收", () => {
    const stdout = [
      "2026-11-13 10:00:00 INFO some log line=not-a-counter",
      "\tCounters: 3",
      "\t\tFile System Counters",
      "\t\t\tFILE: Number of bytes read=123",
      "\t\tMap-Reduce Framework",
      "\t\t\tMap input records=9",
    ].join("\n")
    const c = parseCounters(stdout)
    assert.strictEqual(c["MAP_INPUT_RECORDS"], 9)
    assert.strictEqual(c["Map-Reduce Framework/MAP_INPUT_RECORDS"], 9)
    assert.strictEqual(c["FILE: Number of bytes read"], 123)
    assert.strictEqual(c["not-a-counter"], undefined, "Counters 段之前不收")
  })

  t("parseCounters：无 Counters 段 → {}", () => {
    assert.deepStrictEqual(parseCounters("no counters here"), {})
  })

  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
