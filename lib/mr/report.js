"use strict"
/**
 * RunReport——MR 执行器的唯一输出契约（docs/MR-EXECUTOR.md §4.3）。
 *
 * 职责边界：**只报事实，不算分**——score / step.point / 竞答公式全归教学层
 * （TEACHING-SPEC），本模块的形状里没有计分位。使用规约：任何阶段失败都返回报告
 * （stage 指明死在哪），不抛异常；构造器只在程序员误用（stage 拼错）时抛。
 *
 * stage 语义：REPORT_STAGES 是失败落点枚举；成功终态 stage = "done"。
 *   spec → collect → scaffold → validate → build → submit → assert → done
 * 诊断定位：file/line 是织入产物坐标，studentLine 是回映后的学生行号（M1 remap 的
 * 产出）——学生看到的必须是后者。
 */

const REPORT_STAGES = ["spec", "collect", "scaffold", "validate", "build", "submit", "assert"]

/** 空 report：ok:true + stage:"done"（没有坏消息就是好消息）。 */
const emptyReport = spec => ({
  specVersion: spec?.specVersion ?? 1,
  id: spec?.id ?? "",
  scaffold: spec?.scaffold ?? "body",
  mode: spec?.mode ?? "local",
  ok: true,
  stage: "done",
  diagnostics: [],
  asserts: [],
  job: null,
  artifacts: {},
})

/** 记一条诊断。level 默认 error；file/line/studentLine 可选（见头部注释）。 */
const addDiagnostic = (report, d) => {
  report.diagnostics.push({
    level: d.level ?? "error",
    kind: d.kind,
    message: d.message,
    ...(d.file !== undefined ? { file: d.file } : {}),
    ...(d.line !== undefined ? { line: d.line } : {}),
    ...(d.studentLine !== undefined ? { studentLine: d.studentLine } : {}),
  })
  return report
}

/** 标记失败落点：ok=false + stage，可附带一条诊断。stage 拼错是程序员错误，抛。 */
const failAt = (report, stage, diagnostic) => {
  if (!REPORT_STAGES.includes(stage)) {
    throw new Error(`failAt：未知 stage “${stage}”（可用：${REPORT_STAGES.join(" / ")}）`)
  }
  report.ok = false
  report.stage = stage
  if (diagnostic) addDiagnostic(report, diagnostic)
  return report
}

/** 记一条断言结果（§4.3 形状：{kind, passed, expected?, actual?}）。失败后仍可记录——
 *  断言阶段的部分结果要进报告供教学层展示。 */
const addAssert = (report, a) => {
  report.asserts.push({
    kind: a.kind,
    passed: !!a.passed,
    ...(a.expected !== undefined ? { expected: a.expected } : {}),
    ...(a.actual !== undefined ? { actual: a.actual } : {}),
  })
  return report
}

module.exports = { REPORT_STAGES, emptyReport, addDiagnostic, failAt, addAssert }
