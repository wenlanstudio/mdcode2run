"use strict"
/**
 * class-shape——class 档（L3）与 project 档（L4）的形状校验（MR-EXECUTOR §3/§5）。
 *
 * L3 类名契约：Driver 由骨架生成时靠约定名引用 Mapper/Reducer，类名不符就装配不上——
 * 显式比对，不靠编译器。L4 主类探测：扫 public static void main，或由 job.mainClass
 * 显式声明；project 的 javac 诊断不经 remap（零织入 = 学生行号即报告行号）。
 * 轻量探针：空白归一后 includes（draft §5：正则 + 编译兜底，不引入 Java parser）。
 */
const norm = s => String(s ?? "").replace(/\s+/g, " ").trim()

const ROLE_CLS = { map: "Mapper", reduce: "Reducer", combine: "Combiner", partition: "Partitioner" }
const ROLE_BASE = { map: "Mapper", reduce: "Reducer", combine: "Reducer", partition: "Partitioner" }
const ROLE_GENERICS = types => ({
  map: [...types.in, ...types["map-out"]],
  reduce: [...types["map-out"], ...types.out],
  combine: [...types["map-out"], ...types["map-out"]],
  partition: [...types["map-out"]],
})

/**
 * L3：类名 = {name}<Stage>、extends <base><泛型>、禁 package；缺 map/reduce 类点名。
 * @param {object} spec JobSpec（scaffold === "class"）
 */
const classShapeCheck = spec => {
  const diagnostics = []
  const job = spec.job ?? {}
  const name = String(job.name ?? "")
  const byRole = {}
  for (const s of spec.sources ?? []) byRole[s.role] = s
  for (const role of ["map", "reduce"]) {
    if (!byRole[role]) diagnostics.push({ kind: "shape", message: `缺 ${role} 类片段（\`\`\`java ${role}）` })
  }
  const types = job.types ?? null
  for (const s of spec.sources ?? []) {
    if (!(s.role in ROLE_CLS)) continue              // driver 片段不是类
    const code = norm(s.code)
    if (/^package\s/.test(code)) diagnostics.push({ kind: "shape", message: `${s.role} 类禁 package 声明——骨架生成的 Driver 以同名类直接引用` })
    const expected = `public class ${name}${ROLE_CLS[s.role]} extends ${ROLE_BASE[s.role]}<`
    if (!code.includes(norm(expected))) {
      diagnostics.push({ kind: "shape", message: `${s.role} 类声明应为 \`public class ${name}${ROLE_CLS[s.role]} extends ${ROLE_BASE[s.role]}<…>\`——类名契约是骨架 Driver 的装配依据` })
      continue
    }
    if (types) {
      const generics = ROLE_GENERICS(types)[s.role].join(", ")
      const base = ROLE_BASE[s.role]
      const m = new RegExp(`extends ${base}\\s*<\\s*([^>]+?)\\s*>`).exec(norm(s.code))
      if (!m) diagnostics.push({ kind: "shape", message: `${s.role} 类缺 extends ${base}<…> 泛型声明` })
      else if (m[1].split(",").map(x => x.trim()).join(", ") !== generics) {
        diagnostics.push({ kind: "shape", message: `${s.role} 类泛型应为 <${generics}>（来自 mr-job.types），收到 <${m[1].trim()}>` })
      }
    }
  }
  return diagnostics
}

/**
 * L4：主类解析——显式声明则验证存在且有 main；未声明则探测（恰一个才通过）。
 * 通过时把解析结果写回 w.mainClass（build 的 jar cfe / 提交 argv 用）。
 * @param {object} spec JobSpec（scaffold === "project"）
 * @param {object} w weaveProject 的产出（files：{relpath: {code}}）
 */
const projectCheck = (spec, w) => {
  const diagnostics = []
  const declared = spec.job?.mainClass
  const withMain = []
  for (const [path, f] of Object.entries(w.files ?? {})) {
    if (/public\s+static\s+void\s+main\s*\(/.test(f.code)) withMain.push(path)
  }
  /** 源码坐标：包名 + 类名 + 全名。 */
  const at = (p) => {
    const pkg = (/^\s*package\s+([\w.]+)\s*;/m.exec(w.files[p].code) || [])[1] ?? ""
    const cls = (/(?:public\s+)?(?:final\s+)?class\s+([A-Za-z_]\w*)/.exec(w.files[p].code) || [])[1] ?? ""
    return { pkg, cls, full: pkg ? `${pkg}.${cls}` : cls }
  }
  if (declared) {
    // 全名（含点）按全名全等；简名（无点）只按类名匹配——姓名包名场景讲义写
    // `mainClass: WordCountMain`，全班通用；同机残留别的包时按歧义点名，不静默挑一个。
    const full = declared.includes(".")
    const hits = Object.keys(w.files ?? {})
      .map(p => ({ p, ...at(p) }))
      .filter(x => (full ? x.full === declared : x.cls === declared))
      .filter(x => /public\s+static\s+void\s+main\s*\(/.test(w.files[x.p].code))
    if (!hits.length) {
      diagnostics.push({ kind: "shape", message: `声明的主类 ${declared} 不在工程里（或没有 public static void main）` })
    } else if (hits.length > 1) {
      diagnostics.push({
        kind: "shape",
        message: `入口歧义：${declared} 匹配到多个类（${hits.map(x => x.full).join("、")}）——删掉多余包，或把 mr-job.mainClass 写成全名`,
      })
    } else {
      w.mainClass = hits[0].full
    }
  } else {
    if (!withMain.length) diagnostics.push({ kind: "shape", message: "没找到主类：工程里没有 public static void main（或在 mr-job.mainClass 显式声明）" })
    else if (withMain.length > 1) diagnostics.push({ kind: "shape", message: `入口歧义：多个类带 main（${withMain.join("、")}）——在 mr-job.mainClass 显式声明一个` })
    else w.mainClass = at(withMain[0]).full
  }
  return diagnostics
}

module.exports = { classShapeCheck, projectCheck }
