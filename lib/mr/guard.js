"use strict"
/**
 * 提前做守卫 + 通过判定（TEACHING-SPEC §四 / MR-EXECUTOR §11 第 4、5 项）。
 *
 * 与**锁序**互补：锁序往前看（前步没过不给下一步，服务端 `t_step_record` 校验），
 * 守卫往后看（提交第 i 步时查第 i+1..n 步是不是已经被做掉）。「后续」按教师录制
 * trace 的序列定义，绝不按 `<!--step-->` 在文档里的先后。
 *
 * 两形态只查「做过没有」的**事实**：
 *   ① 工程里出现第 >i 步 TODO **明确声明**的类 → 诊断拦下；没有类名声明的
 *      （file= 型占位、额外 helper 类）只标 suspicious，不拦（防抄强版被误伤）。
 *   ② **学生本地执行记录**（localRuns()）里出现第 >i 步块的执行 → 拦（只看存在，
 *      不看成败）。教师录制 trace 只用于定序，绝不当作学生做过的事实——否则
 *      教师跑通每一步后，学生提交任何一步都会被形态②误拦（P1 第六刀双源分离）。
 * 不比对代码内容、不比对 md 文本。
 *
 * 通过判定是「供教学层消费的事实组合」，引擎不算分、不替教学层下结论：
 * 返回断言总数/通过数/执行记录 + 一个参考布尔，教学层可自行按姿态取舍。
 */
const { todoBlocks } = require("./todo")
const { hasClass } = require("./requires")

/** 从 .java 内容里抽出顶层类型声明名（只用于 suspicious 提示，不参与拦截）。 */
const declaredClasses = files => {
  const out = []
  const re = /\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g
  for (const f of files ?? []) {
    let m
    re.lastIndex = 0
    while ((m = re.exec(String(f?.content ?? "")))) out.push({ name: m[1], path: f.path })
  }
  return out
}

/**
 * @param {string} md 当前讲义
 * @param {string} stepId 正在提交的步骤
 * @param {object} ctx { steps, parsed, projectFiles?, entries?, runs? }
 *   steps = stepsOf() 的步骤数组（已按教师 trace 序，尾部是未开始的补位）
 *   parsed = parseSteps(md) 的归组结果
 *   runs / entries = 学生本地执行记录（门面传 localRuns()）；`runs` 优先，
 *   `entries` 保留作旧调用兼容。二者都不是教师录制序列。
 * @returns {{blocked: boolean, laterStepIds: string[], diagnostics: object[],
 *            suspicious: object[], problems: string[]}}
 */
const checkAhead = (md, stepId, { steps = [], parsed = {}, projectFiles = [], entries = [], runs = null } = {}) => {
  const problems = []
  const index = steps.findIndex(s => s.stepId === stepId)
  if (index < 0) {
    return { blocked: false, laterStepIds: [], diagnostics: [], suspicious: [], problems: [`未知 stepId “${stepId}”：不在教师录制 trace 的步骤序列里`] }
  }
  const later = steps.slice(index + 1)
  const laterIds = later.map(s => s.stepId)
  const diagnostics = []
  const suspicious = []

  // ── 形态①：后续 TODO 声明的类是否已出现在学生工程 ──
  const todoByLine = new Map(todoBlocks(md).map(b => [b.line, b]))
  const laterTodoLines = new Set(later.flatMap(s => s.todoLines ?? []))
  const declaredTodoClasses = new Set()
  for (const b of todoBlocks(md)) if (b.todo?.class) declaredTodoClasses.add(b.todo.class)

  for (const line of laterTodoLines) {
    const t = todoByLine.get(line)?.todo ?? {}
    if (t.class) {
      const hit = (projectFiles ?? []).find(f => hasClass([f], t.class))
      if (hit) {
        diagnostics.push({
          kind: "guard-project",
          message: `提前做守卫：工程里已有 ${t.class}（${hit.path}），它属于后续步骤 ${laterIds.join(" / ")}——请先完成并提交当前步骤`,
        })
      }
    } else {
      // file= 型占位没有类名声明，无法归因：只提示，不拦
      suspicious.push({ kind: "todo-no-class", line, file: t.file ?? null, message: `后续步骤的 TODO 块（第 ${line + 1} 行）用 file= 定位，未声明类名，只标可疑不拦` })
    }
  }
  // 工程里声明了、但任何 TODO 都没声明的类：可能是提前做的后续类，也可能是正常
  // helper / Driver ——按「宽松+提示」只标可疑，绝不当拦截依据
  for (const c of declaredClasses(projectFiles)) {
    if (!declaredTodoClasses.has(c.name)) suspicious.push({ kind: "extra-class", name: c.name, path: c.path })
  }

  // ── 形态②：后续步骤的块是否在**学生本地执行记录**里 ──
  const laterBlockLines = new Set(later.flatMap(s => s.blockLines ?? []))
  for (const e of runs ?? entries ?? []) {
    if (e.src === "document") continue                 // 整份作业运行不是某一块的 ▶
    if (laterBlockLines.has(e.line)) {
      diagnostics.push({
        kind: "guard-trace",
        message: `提前做守卫：执行记录里已有后续步骤的块（第 ${e.line + 1} 行，#${e.n}）——不允许先做后面的步骤`,
      })
      break                                           // 一条足够，别刷屏
    }
  }
  return { blocked: diagnostics.length > 0, laterStepIds: laterIds, diagnostics, suspicious, problems }
}

/**
 * 通过判定的事实组合：一步断言全过 **且** 该步块有成功执行记录（「做过且做对」）。
 * 只报事实——`passed` 是给教学层的参考布尔，不是计分，也不写 t_step_record。
 */
const stepVerdict = step => {
  const asserts = step?.asserts ?? []
  const assertsPassed = asserts.filter(a => a.passed !== false).length
  const executed = !!step?.executed
  const reasons = []
  if (!executed) reasons.push("该步无成功执行记录")
  if (!asserts.length) reasons.push("该步无已归因的断言记录（fm asserts 无正文行号，需宿主传 assertsByStep）")
  else if (assertsPassed !== asserts.length) reasons.push(`断言未全过（${assertsPassed}/${asserts.length}）`)
  return {
    stepId: step?.stepId ?? "",
    assertsTotal: asserts.length, assertsPassed, executed,
    passed: executed && asserts.length > 0 && assertsPassed === asserts.length,
    reasons,
  }
}

module.exports = { checkAhead, stepVerdict, declaredClasses }
