"use strict"
/**
 * P1 第五刀：提前做守卫两形态 + 通过判定（TEACHING-SPEC §四 / MR-EXECUTOR §11 第 4、5 项）。
 *
 * 核心回归：守卫**往后看**且「后续」按教师录制 trace 的序列，不是文档序；只查做过
 * 没有的事实，不比对代码内容 / md 文本；未声明类只标可疑不拦；通过判定只报事实不算分。
 * 全离线零 JDK。
 *
 * 测试壳铁律：异步用例必须 await。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")
const { parseSteps, stepsFromTrace } = require("../lib/mr/steps")
const { checkAhead, stepVerdict } = require("../lib/mr/guard")

let passed = 0
const failures = []
const pending = []
const t = (name, fn) => {
  const p = (async () => { await fn(); passed += 1 })().catch(e => failures.push(`${name}\n    ${e.message}`))
  pending.push(p)
}

const LAB = `---
title: t
mr-job:
  scaffold: project
  name: WordCount
  mainClass: WordCountMain
  projectDir: code
  input: data/a.txt
  output: out/wc
---

# 实验

<!--step id=s1-->
\`\`\`bash
hdfs dfs -mkdir -p /input
\`\`\`

<!--step id=s2-->
\`\`\`bash
hdfs dfs -put a.txt /input
\`\`\`
\`\`\`java todo class=WordCountMapper
（占位）
\`\`\`

<!--step id=s3-->
\`\`\`bash
hdfs dfs -ls /input
\`\`\`
\`\`\`java todo class=WordCountReducer
（占位）
\`\`\`
`
const lineOf = needle => LAB.split("\n").findIndex(l => l.includes(needle)) - 1
const L1 = lineOf("hdfs dfs -mkdir")
const L2 = lineOf("hdfs dfs -put")
const L3 = lineOf("hdfs dfs -ls")

const ent = (line, n, ok = true, over = {}) => ({ ch: 10, n, family: "shell", line, hash: "h", ok, ts: n, src: "run", ...over })
const projectOf = (...names) => names.map(n => ({ path: `${n}.java`, content: `package cn.lab; public class ${n} {}` }))

t("形态①：后续 TODO 声明的类已出现在工程 → 拦；前序的类不拦", () => {
  // trace 序 s2 → s1：按 trace 序提交 s1 时，后续只有 s3（文档序会把 s2 也算进去）
  const entries = [ent(L2, 1), ent(L1, 2)]
  const { steps } = stepsFromTrace(LAB, entries)
  assert.deepStrictEqual(steps.map(s => s.stepId), ["s2", "s1", "s3"])
  const ctx = { steps, parsed: parseSteps(LAB), projectFiles: projectOf("WordCountMapper", "WordCountReducer"), entries }
  const r = checkAhead(LAB, "s1", ctx)
  assert.deepStrictEqual(r.laterStepIds, ["s3"], "后续按 trace 序，不是文档序")
  assert.strictEqual(r.blocked, true)
  assert.ok(r.diagnostics.some(d => d.kind === "guard-project" && d.message.includes("WordCountReducer")))
  assert.ok(!r.diagnostics.some(d => d.message.includes("WordCountMapper")), "s2 是前序，不算提前做")
  // 只有前序的类 → 放行
  const ok = checkAhead(LAB, "s1", { ...ctx, projectFiles: projectOf("WordCountMapper") })
  assert.strictEqual(ok.blocked, false)
})

t("形态①宽松：file= 占位无类名声明 + 额外 helper 类 → 只标可疑不拦", () => {
  const md = LAB.replace("todo class=WordCountReducer", "todo file=src/Driver.java")
  const { steps } = stepsFromTrace(md, [ent(L2, 1), ent(L1, 2)])
  const r = checkAhead(md, "s1", {
    steps, parsed: parseSteps(md),
    projectFiles: [...projectOf("Helper", "WordCountMain"), { path: "src/Driver.java", content: "public class Driver {}" }],
  })
  assert.strictEqual(r.blocked, false)
  assert.ok(r.suspicious.some(s => s.kind === "todo-no-class"), "file= 占位标可疑")
  assert.ok(r.suspicious.some(s => s.kind === "extra-class" && s.name === "Helper"), "未声明类标可疑")
})

t("形态②：后续步骤的块已有执行记录 → 拦（只看存在，不看成败）", () => {
  const { steps } = stepsFromTrace(LAB, [ent(L1, 1), ent(L2, 2)])
  const laterBlocks = new Set(steps.find(s => s.stepId === "s3").blockLines)
  const hit = [...laterBlocks][0]
  const r = checkAhead(LAB, "s2", {
    steps, parsed: parseSteps(LAB), projectFiles: [],
    entries: [ent(L1, 1), ent(L2, 2), ent(hit, 3, false)],   // 失败的也算「做过」
  })
  assert.strictEqual(r.blocked, true)
  assert.ok(r.diagnostics.some(d => d.kind === "guard-trace"))
  const none = checkAhead(LAB, "s2", { steps, parsed: parseSteps(LAB), projectFiles: [], entries: [ent(L1, 1), ent(L2, 2)] })
  assert.strictEqual(none.blocked, false)
})

t("提交最后一步：无后续 → 直接放行；未知 stepId → 人话诊断", () => {
  const { steps } = stepsFromTrace(LAB, [ent(L1, 1), ent(L2, 2), ent(L3, 3)])
  const last = checkAhead(LAB, "s3", { steps, parsed: parseSteps(LAB) })
  assert.strictEqual(last.blocked, false)
  assert.deepStrictEqual(last.laterStepIds, [])
  const unknown = checkAhead(LAB, "sX", { steps, parsed: parseSteps(LAB) })
  assert.ok(unknown.problems.some(p => p.includes("不在教师录制 trace")))
})

t("stepVerdict：断言全过 且 有成功执行记录才算通过（只报事实，无计分位）", () => {
  const step = { stepId: "s1", executed: true, asserts: [{ kind: "counter", passed: true }, { kind: "check-file", passed: true }] }
  const v = stepVerdict(step)
  assert.strictEqual(v.passed, true)
  assert.deepStrictEqual([v.assertsTotal, v.assertsPassed, v.executed], [2, 2, true])
  assert.ok(!("score" in v) && !("point" in v))
  assert.strictEqual(stepVerdict({ ...step, executed: false }).passed, false)
  assert.strictEqual(stepVerdict({ ...step, asserts: [{ passed: false }] }).passed, false)
  const noAsserts = stepVerdict({ ...step, asserts: [] })
  assert.strictEqual(noAsserts.passed, false, "无已归因断言不能算「做对」")
  assert.ok(noAsserts.reasons.some(r => r.includes("无已归因")))
})

t("门面 guardStep：按 trace 序定后续，工程注入免 I/O，不算分", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-guard-"))
  const documentPath = path.join(dir, "lab.md")
  const engine = createEngine({ documentPath, documentDir: dir })
  const jsonl = [
    JSON.stringify({ v: 1, doc: documentPath }),
    JSON.stringify(ent(L2, 1)),
    JSON.stringify(ent(L1, 2)),
  ].join("\n")
  assert.strictEqual(engine.traceLoad(jsonl).loaded, 2)
  const opts = { projectFiles: projectOf("WordCountMapper", "WordCountReducer") }
  const r = engine.guardStep(LAB, "s1", opts)
  assert.deepStrictEqual(r.laterStepIds, ["s3"])
  assert.strictEqual(r.blocked, true)
  assert.ok(r.diagnostics.some(d => d.kind === "guard-project"))
  assert.ok(r.verdict && !("score" in r.verdict))
  const pass = engine.guardStep(LAB, "s1", { projectFiles: projectOf("WordCountMapper") })
  assert.strictEqual(pass.blocked, false)
  assert.strictEqual(pass.verdict.stepId, "s1")
})

t("锁序归教学层：guardStep 不写 t_step_record、不改 journal", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-guard-"))
  const engine = createEngine({ documentPath: path.join(dir, "lab.md"), documentDir: dir })
  const before = engine.traceEntries().length
  engine.guardStep(LAB, "s1", { projectFiles: [] })
  assert.strictEqual(engine.traceEntries().length, before)
})

;(async () => {
  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
