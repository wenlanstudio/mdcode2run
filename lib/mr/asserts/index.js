"use strict"
/**
 * asserts——JobSpec.asserts 逐条执行（M4，MR-EXECUTOR §6：observe 之后、report 之前）。
 *
 * 职责边界：**判分规则是数据（spec.asserts），执行器只报事实**——score 归教学层。
 * 四种 kind（词汇见 lib/mr/spec.js）：
 *   match-output  真实输出比对（主证据）：golden.path 文件按 compare（exact/sorted-lines）
 *                 与 golden.content 归一比对——文本归一 = trim + \r\n→\n
 *   counter       job.counters 查名（裸名/组名都命中），恰一阈值 gte/lte/eq
 *   check-file    章工作目录内文件存在性（mode present|absent）
 *   static-rule   禁用 API 类静态规则：pattern 出现在学生/织入源码 → 不过
 * 任何断言失败 → 记录照收、stage="assert"（部分结果也要进报告供教学层展示）。
 */
const fs = require("fs")
const path = require("path")

const norm = s => String(s ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()

const checkCounter = (counters, a) => {
  const name = Object.keys(counters ?? {}).find(k => k === a.name || k.toUpperCase() === String(a.name).toUpperCase())
  const v = name === undefined ? null : counters[name]
  if (v === null) return { passed: false, actual: "counter 缺失" }
  const th = a.gte !== undefined ? ["gte", v >= a.gte] : a.lte !== undefined ? ["lte", v <= a.lte] : ["eq", v === a.eq]
  return { passed: th[1], actual: String(v) }
}

const checkGolden = (spec, workdir) => {
  const g = spec.golden
  if (!g) return { passed: false, expected: "", actual: "声明了 match-output 但没有 golden（期望内容）" }
  const full = path.join(workdir, g.path)
  let actual
  try { actual = norm(fs.readFileSync(full, "utf8")) } catch { return { passed: false, expected: g.content, actual: `产物缺失：${g.path}` } }
  const expected = norm(g.content)
  if (g.compare === "sorted-lines") {
    const s = t => t.split("\n").filter(x => x.trim()).sort().join("\n")
    return { passed: s(actual) === s(expected), expected: g.content, actual }
  }
  return { passed: actual === expected, expected: g.content, actual }
}

/**
 * 逐条执行断言。
 * @param {object} spec JobSpec
 * @param {{workdir: string, job: object, w: object}} ctx job = observe 产出（counters 等）
 * @returns {{kind, passed, expected?, actual?}[]}
 */
const runAsserts = (spec, ctx) => {
  const records = []
  for (const a of spec.asserts ?? []) {
    if (a.kind === "match-output") {
      records.push({ kind: "match-output", ...checkGolden(spec, ctx.workdir) })
    } else if (a.kind === "counter") {
      records.push({ kind: "counter", ...checkCounter(ctx.job?.counters, a) })
    } else if (a.kind === "check-file") {
      const full = path.join(ctx.workdir, a.path)
      const present = fs.existsSync(full) && fs.statSync(full).isFile()
      const passed = a.mode === "absent" ? !present : present
      records.push({ kind: "check-file", passed, expected: `${a.path} ${a.mode}`, actual: present ? "存在" : "不存在" })
    } else if (a.kind === "static-rule") {
      if (!a.pattern) { records.push({ kind: "static-rule", passed: true, expected: a.rule, actual: "无 pattern，规则留判分层" }); continue }
      const re = new RegExp(a.pattern)
      const hit = Object.entries(ctx.w?.files ?? {}).find(([, f]) => re.test(f.code))
      records.push({ kind: "static-rule", passed: !hit, expected: a.rule, actual: hit ? `命中 ${hit[0]}` : "未命中" })
    } else {
      records.push({ kind: a.kind, passed: false, actual: "未知断言 kind" })
    }
  }
  return records
}

module.exports = { runAsserts }
