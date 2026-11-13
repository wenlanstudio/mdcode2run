"use strict"
/**
 * P1 第六刀：双源分离（MR-EXECUTOR §11）。
 *
 * 教师录制 trace 随发布物下发，只回答「合法步骤序列是什么」；学生本地执行记录只回答
 * 「做过没有」。两者混在一个 journal 时：教师每条都 ok ⇒ steps[].executed 恒真，
 * 教师跑过后续块 ⇒ 学生提交任何一步都被守卫形态②恒拦。本套专盯这两个回归，
 * 并证明分离后守卫该拦的时候依然拦。全离线零 JDK。
 *
 * 测试壳铁律：异步用例必须 await。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")
const { stepsFromTrace } = require("../lib/mr/steps")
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

<!--step id=s3-->
\`\`\`bash
hdfs dfs -ls /input
\`\`\`
`
const lineOf = needle => LAB.split("\n").findIndex(l => l.includes(needle)) - 1
const L1 = lineOf("hdfs dfs -mkdir")
const L2 = lineOf("hdfs dfs -put")
const L3 = lineOf("hdfs dfs -ls")
const BAD = LAB.replace("  scaffold: project", "  scaffold: projec")  // spec 门禁即停，零编译

const ent = (line, n, ok = true, over = {}) => ({ ch: 10, n, family: "shell", line, hash: "h", ok, ts: n, src: "run", ...over })
/** 教师录制序列：乱序可重复（s2 → s1 → s3 → s2），每条都 ok。 */
const TEACHER = [ent(L2, 1), ent(L1, 2), ent(L3, 3), ent(L2, 4)]
/** 教师机路径与学生机必然不同；头行 doc 只作记录，不该被归属校验挡下。 */
const teacherJsonl = [
  JSON.stringify({ v: 1, doc: "D:/teacher-machine/course/doc/lab.md" }),
  ...TEACHER.map(e => JSON.stringify(e)),
].join("\n")
const studentJsonl = (doc, rows) => [
  JSON.stringify({ v: 1, doc }),
  ...rows.map(r => JSON.stringify(r)),
].join("\n")
const mk = extra => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-dual-"))
  const documentPath = path.join(dir, "lab.md")
  return { dir, documentPath, engine: createEngine({ documentPath, documentDir: dir, ...extra }) }
}

// ── 纯函数层：两个源各管各的 ─────────────────────────────────────────

t("stepsFromTrace：教师序列全 ok、学生零执行 ⇒ executed 全 false", () => {
  const { steps } = stepsFromTrace(LAB, TEACHER, { runs: [] })
  assert.deepStrictEqual(steps.map(s => s.stepId), ["s2", "s1", "s3"], "定序仍来自教师序列")
  assert.deepStrictEqual(steps.map(s => s.executed), [false, false, false], "教师做过 ≠ 学生做过")
  assert.deepStrictEqual(steps.map(s => s.outputSummary.runs), [0, 0, 0])
  assert.strictEqual(stepVerdict(steps[0]).passed, false)
})

t("stepsFromTrace：学生只跑了 s1 ⇒ 只有 s1 executed，序列不变", () => {
  const { steps } = stepsFromTrace(LAB, TEACHER, { runs: [ent(L1, 1), ent(L1, 2, false)] })
  assert.deepStrictEqual(steps.map(s => s.stepId), ["s2", "s1", "s3"])
  assert.deepStrictEqual(steps.map(s => s.executed), [false, true, false])
  assert.deepStrictEqual(steps[1].outputSummary.runs, 2)
  assert.strictEqual(steps[1].outputSummary.okCount, 1)
})

t("stepsFromTrace：不传 runs 退回 sequence（旧调用零破坏）", () => {
  const { steps } = stepsFromTrace(LAB, TEACHER)
  assert.deepStrictEqual(steps.map(s => s.executed), [true, true, true])
  assert.strictEqual(steps[0].outputSummary.runs, 2, "s2 重复执行记两次")
})

t("stepsFromTrace：学生记录顺序/内容都不改定序，序列外的记录不进面板", () => {
  const runs = [ent(L3, 1), ent(L1, 2), ent(L2, 3), ent(9999, 4)]
  const { steps } = stepsFromTrace(LAB, TEACHER, { runs })
  assert.deepStrictEqual(steps.map(s => s.stepId), ["s2", "s1", "s3"], "顺序不来自学生记录")
  assert.deepStrictEqual(steps.map(s => s.executed), [true, true, true])
})

t("checkAhead：教师跑了后续块不算学生提前做；学生真跑了才拦", () => {
  const { steps } = stepsFromTrace(LAB, TEACHER, { runs: [] })
  const clean = checkAhead(LAB, "s1", { steps, runs: [], projectFiles: [] })
  assert.strictEqual(clean.blocked, false, "教师序列不得喂给守卫形态②")
  const hit = checkAhead(LAB, "s1", { steps, runs: [ent(L3, 1, false)], projectFiles: [] })
  assert.strictEqual(hit.blocked, true, "分离后守卫依然有效")
  assert.ok(hit.diagnostics.some(d => d.kind === "guard-trace"))
})

// ── 门面层：教师 trace 不进 journal / sidecar ─────────────────────────

t("setTeacherTrace：只进内存只读序列，不写 journal、不落 sidecar", () => {
  const { dir, documentPath } = mk()
  const tracePath = path.join(dir, "lab.md.trace")
  const engine = createEngine({ documentPath, documentDir: dir, tracePath })
  const r = engine.setTeacherTrace(teacherJsonl)
  assert.deepStrictEqual(r, { ok: true, count: 4, bad: 0 })
  assert.strictEqual(engine.teacherTraceOf().length, 4)
  assert.deepStrictEqual(engine.traceEntries(), [], "journal 里没有教师条目")
  assert.ok(!fs.existsSync(tracePath), "sidecar 一个字节都不写")
  assert.ok(!engine.traceOf().includes('"line":' + L2), "traceOf 只含自己的执行记录")
})

t("教师 trace 头行是别的机器路径也能装载；坏格式仍拒；null 清除", () => {
  const { engine } = mk()
  assert.strictEqual(engine.setTeacherTrace(teacherJsonl).ok, true)
  assert.deepStrictEqual(engine.setTeacherTrace(null), { ok: true, count: 0, bad: 0 })
  assert.deepStrictEqual(engine.teacherTraceOf(), [])
  const bad = engine.setTeacherTrace("不是 JSONL\n{x}\n")
  assert.strictEqual(bad.ok, false)
  assert.ok(bad.error.includes("首行"))
})

t("createEngine({teacherTrace}) 与显式装载等价；可传条目数组", () => {
  const a = mk({ teacherTrace: teacherJsonl })
  assert.strictEqual(a.engine.teacherTraceOf().length, 4)
  const b = mk()
  assert.strictEqual(b.engine.setTeacherTrace(TEACHER).count, 4)
  assert.deepStrictEqual(b.engine.teacherTraceOf(), a.engine.teacherTraceOf())
})

t("stepsOf：注入教师序列后学生未执行 ⇒ 全灰（阻断复现）", () => {
  const { engine } = mk({ teacherTrace: teacherJsonl })
  const out = engine.stepsOf(LAB)
  assert.deepStrictEqual(out.steps.map(s => s.stepId), ["s2", "s1", "s3"])
  assert.deepStrictEqual(out.steps.map(s => s.executed), [false, false, false])
})

t("guardStep：教师序列不误拦；学生记录才是守卫事实来源", () => {
  const { engine } = mk({ teacherTrace: teacherJsonl })
  const clean = engine.guardStep(LAB, "s1", { projectFiles: [] })
  assert.strictEqual(clean.blocked, false)
  assert.deepStrictEqual(clean.laterStepIds, ["s3"], "后续按教师序列 s2→s1→s3")
  assert.strictEqual(clean.verdict.executed, false)
  assert.strictEqual(clean.verdict.passed, false)
})

t("学生真跑一步后：该步点亮，且不影响其余步；守卫仍只看学生记录", () => {
  const { documentPath, engine } = mk({ teacherTrace: teacherJsonl })
  assert.strictEqual(engine.traceLoad(studentJsonl(documentPath, [ent(L1, 1)])).loaded, 1)
  const out = engine.stepsOf(LAB)
  assert.deepStrictEqual(out.steps.map(s => s.executed), [false, true, false])
  const clean = engine.guardStep(LAB, "s1", { projectFiles: [] })
  assert.strictEqual(clean.blocked, false, "教师的后续块记录不算学生提前做")
  assert.strictEqual(clean.verdict.executed, true)
})

t("学生提前做了后续块 ⇒ 守卫形态②照拦（分离不是削弱守卫）", () => {
  const { documentPath, engine } = mk({ teacherTrace: teacherJsonl })
  engine.traceLoad(studentJsonl(documentPath, [ent(L1, 1), ent(L3, 2, false)]))
  const r = engine.guardStep(LAB, "s1", { projectFiles: [] })
  assert.strictEqual(r.blocked, true)
  assert.ok(r.diagnostics.some(d => d.kind === "guard-trace"))
})

t("runDocument 的 report.steps 同走双源；document 级记账不污染 localRuns", async () => {
  const { engine } = mk({ teacherTrace: teacherJsonl })
  const r = await engine.runDocument(BAD)
  assert.strictEqual(r.stage, "spec")
  assert.deepStrictEqual(r.steps.map(s => s.stepId), ["s2", "s1", "s3"])
  assert.deepStrictEqual(r.steps.map(s => s.executed), [false, false, false])
  assert.strictEqual(engine.localRuns().length, 0, "document 级整份作业不归属任何 step")
  assert.strictEqual(engine.traceEntries().length, 1, "但『跑过』仍记一条事实")
})

t("单次调用可临时覆盖双源（离线回放/宿主注入），不改变全局状态", () => {
  const { engine } = mk({ teacherTrace: teacherJsonl })
  const out = engine.stepsOf(LAB, { teacherTrace: [ent(L1, 1)], localRuns: [ent(L1, 1)] })
  assert.deepStrictEqual(out.steps.map(s => s.stepId), ["s1", "s2", "s3"])
  assert.strictEqual(out.steps[0].executed, true)
  assert.strictEqual(engine.teacherTraceOf().length, 4, "临时覆盖不改写已装载序列")
})

;(async () => {
  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
