"use strict"
/**
 * step 单元归组与按 trace 序聚合（TEACHING-SPEC §3.1 / MR-EXECUTOR §11 第 3 项）。
 *
 * 纯函数、零 I/O、零计分。**不定序**：parseSteps 按文档出现顺序返回单元清单只是为了
 * 查表，它绝不声明执行顺序——步骤的合法序列唯一来源是教师录制 trace，由
 * stepsFromTrace 按 trace 条目序输出（trace 可乱序可重复，如 ls→put→ls）。
 *
 * 只回答三件事：
 *   ① `<!--step id=… name=… point=…-->` 单元的边界与分值载体；
 *   ② 块 / 断言围栏 / TODO 块归属最近前面的 step（点标记，不包内容）；
 *   ③ 给定执行记录，该步「做过没有」（只查事实，不比对代码内容或 md 文本）。
 *
 * **双源分离（P1 第六刀）**：定序用教师录制 trace（sequence，只读、不写 journal），
 * 「做过没有」用学生本地执行记录（runs）。两者共用一个 journal 会让教师每条 ok 的
 * 记录把 executed 全点亮、守卫形态②恒拦——所以绝不能混。见 MR-EXECUTOR §11。
 *
 * 断言结果的 step 归因留给调用方（assertsByStep）：现有 JobSpec 的 asserts 来自
 * front-matter，没有正文行号，硬按位置分配必然错配——门面只在无歧义时才归。
 */

const { parseFences } = require("../fences")

const STEP_MARK = /^<!--\s*step\b([^>]*)-->\s*$/
const ASSERT_FENCES = new Set(["check-code", "match-output", "sql-result"])
const KV = /([A-Za-z][\w-]*)=(?:"([^"]*)"|'([^']*)'|([^\s]+))/g
const TODO_INFO = /(?:^|\s)todo(?:\s|$)/

/** `id=r1 name="第一步" point=7` → 参数对象（值可引号，照围栏标注串同款规矩）。 */
const paramsOf = text => {
  const out = {}
  KV.lastIndex = 0
  let m
  while ((m = KV.exec(text))) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? ""
  return out
}

/**
 * 归组一篇讲义的 step 单元。**不产顺序结论**。
 * @param {string} md 讲义全文
 * @returns {{steps: object[], problems: string[], orphanBlocks: number[], fences: object[]}}
 *   step = {id, name, point, line, end, blockLines[], assertLines[], todoLines[]}
 *   blockLines 收可执行/可回填块（code/setup/todo/file），demo/invalid 不进——
 *   它们不是「做过」的证据。file 块在 A 方案下可点 ▶ 自写盘，算执行块。
 *   assertLines 收载荷围栏与 expect= 块（静态事实）。
 */
const parseSteps = md => {
  const lines = String(md ?? "").split(/\r?\n/)
  const fences = parseFences(md)
  const inFence = i => fences.some(f => i >= f.line && i < f.end)
  const steps = []
  const problems = []
  const orphanBlocks = []

  for (let i = 0; i < lines.length; i++) {
    if (inFence(i)) continue                       // 代码注释里的 <!--step--> 不是标记
    const m = STEP_MARK.exec(lines[i].trim())
    if (!m) continue
    const p = paramsOf(m[1] || "")
    const at = `第 ${i + 1} 行：<!--step-->`
    if (!p.id) { problems.push(`${at} 缺 id（必填）`); continue }
    if (steps.some(s => s.id === p.id)) { problems.push(`${at} id “${p.id}” 重复`); continue }
    const point = p.point === undefined ? 7 : Number(p.point)
    if (!Number.isFinite(point) || point < 0) { problems.push(`${at} point 须为非负数字，收到 “${p.point}”`); continue }
    steps.push({
      id: p.id, name: p.name || p.id, point,
      line: i, end: lines.length,
      blockLines: [], assertLines: [], todoLines: [],
    })
  }
  for (let i = 1; i < steps.length; i++) steps[i - 1].end = steps[i].line

  const ownerOf = fence => {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (fence.line >= steps[i].line && fence.line < steps[i].end) return steps[i]
    }
    return null
  }
  for (const f of fences) {
    const isTodo = TODO_INFO.test(f.info)
    const isAssert = ASSERT_FENCES.has(f.lang) || f.meta.expect !== undefined
    const owner = ownerOf(f)
    if (!owner) {
      if (isAssert) problems.push(`第 ${f.line + 1} 行：断言围栏出现在首个 <!--step--> 之前，无处归属（TEACHING-SPEC §3.1）`)
      else orphanBlocks.push(f.line)
      continue
    }
    if (isAssert) {
      owner.assertLines.push({
        line: f.line,
        kind: ASSERT_FENCES.has(f.lang) ? f.lang : "expect",
        ...(f.meta.expect !== undefined ? { spec: f.meta.expect } : {}),
      })
    }
    // todo 块由 mr 体裁独立解析（class=/method=/file= 不走通用词表），problems 不作数；
    // job 提交块由管线自管提交，不是学生可逐块 ▶ 的执行块。
    // file 块：A 方案下可点 ▶ 自写盘，算「做过」的执行块（FENCE.md §4）。
    const runnable = isTodo || (!f.meta.job && f.meta.problems.length === 0 &&
      (f.meta.role === "code" || f.meta.role === "setup" || f.meta.role === "file"))
    if (runnable) owner.blockLines.push(f.line)
    if (isTodo) owner.todoLines.push(f.line)
  }
  return { steps, problems, orphanBlocks, fences }
}

/** 行号落在哪个 step 区间（trace 行号与当前文档轻微漂移时的兜底）。 */
const stepIdAt = (steps, line) => {
  for (const s of steps) if (line >= s.line && line < s.end) return s.id
  return null
}

/**
 * 按教师录制 trace 条目序聚合 RunReport.steps —— **顺序只来自 sequence，不来自文档**。
 * 每个 step 单元聚成一条（stepId 去重、取它在序列中首次出现的位置）；同一块的重复
 * 执行体现在 outputSummary.runs/okCount 里，不会把 step 复制成多条。序列里还没出现的
 * step 补位在数组尾部（文档序、executed:false）——教学层要列灰锁步骤，但这段不参与
 * 「按 trace 序」的语义。
 *
 * executed = **学生本地执行记录**里该步存在 ok:true 的条目。按 §11「只查做过没有的
 * 事实」：**不校验 hash、不比对代码内容**（学生版讲义是派生剥离版，hash 必不匹配）。
 * 教师录制 trace 只定序，绝不当作学生做过的事实。
 * outputSummary 是执行记录的输出侧事实摘要；块级 stdout 归 run() 结果契约，
 * 引擎不把整段输出塞进 journal（呼应 TEACHING-SPEC §五证据限长）。
 *
 * `runs` 缺省时退回 `sequence`：未注入教师序列的宿主，traceEntries() 本来就是自己的
 * 执行记录（旧行为零破坏）。一旦宿主注入教师 trace，两个源由门面分开传。
 *
 * @param {string} md 当前讲义
 * @param {object[]} sequence 教师录制 trace（只读序列，已按 ch+n 录制序）
 * @param {object} [opts] { assertsByStep?: {[stepId]: object[]}, runs?: object[] }
 * @returns {{steps: object[], problems: string[]}}
 */
const stepsFromTrace = (md, sequence, { assertsByStep = {}, runs = null } = {}) => {
  const { steps, problems } = parseSteps(md)
  const byLine = new Map()
  for (const s of steps) for (const l of s.blockLines) byLine.set(l, s.id)
  const byId = new Map(steps.map(s => [s.id, s]))
  const order = []
  const records = new Map()
  const idOf = e => byLine.get(e.line) ?? stepIdAt(steps, e.line)

  // ① 定序：只认教师录制序列，先给序列里的每个 step 占位（空记录）
  for (const e of sequence ?? []) {
    if (e.src === "document") continue             // 整份作业运行不是某一块的 ▶
    const id = idOf(e)
    if (!id || records.has(id)) continue
    records.set(id, [])
    order.push(id)
  }

  // ② 事实：只认学生本地执行记录；序列外的记录不进面板（顺序不来自它）
  for (const e of runs ?? sequence ?? []) {
    if (e.src === "document") continue
    const id = idOf(e)
    if (!id || !records.has(id)) continue
    records.get(id).push({ line: e.line, ok: !!e.ok, src: e.src, ts: e.ts ?? 0, ch: e.ch, n: e.n })
  }

  const shape = (s, rec) => {
    const okCount = rec.filter(r => r.ok).length
    return {
      stepId: s.id, name: s.name, point: s.point,
      blockLines: [...s.blockLines], todoLines: [...s.todoLines],
      asserts: (assertsByStep[s.id] ?? []).map(a => ({ ...a })),
      executed: okCount > 0,
      outputSummary: { runs: rec.length, okCount, lastTs: rec.length ? rec[rec.length - 1].ts : 0 },
    }
  }
  const traced = order.map(id => shape(byId.get(id), records.get(id)))
  const seen = new Set(order)
  const pending = steps.filter(s => !seen.has(s.id)).map(s => shape(s, []))
  return { problems, steps: [...traced, ...pending] }
}

module.exports = { parseSteps, stepsFromTrace, stepIdAt, paramsOf, ASSERT_FENCES }
