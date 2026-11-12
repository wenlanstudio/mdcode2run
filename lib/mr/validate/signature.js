"use strict"
/**
 * signature——method 档（L2）的签名校验（MR-EXECUTOR §3/§5）。
 *
 * **L2 签名陷阱**：学生漏写 @Override 且签名写错时，javac 会把它当新方法放行，
 * Job 调用父类默认 map → 编译通过、输出为空。所以这里显式比对签名，不能只靠编译器。
 * 轻量探针（draft §5：正则 + 编译兜底，不引入 Java parser）——空白归一后 includes。
 */
const { stageShapes } = require("../scaffolds/skeleton")

/** 归一空白：签名比对待其上的 includes。 */
const norm = s => String(s ?? "").replace(/\s+/g, " ").trim()

/** 各角色期望的方法形态（签名来自 stageShapes——与织入同一份真源）。 */
const expectOf = (role, types) => {
  const shape = stageShapes(types)[role]
  if (!shape) return null
  return { signature: shape.signature, throws: shape.throws }
}

/**
 * 校验 method 档的学生片段：@Override 在场、签名与 types 一致。
 * @param {object} spec JobSpec（scaffold === "method"，types 三槽在场）
 * @returns {{kind, message}[]} 诊断（空 = 通过）；失败早退由调用方处理
 */
const signatureCheck = spec => {
  const diagnostics = []
  const job = spec.job ?? {}
  const sources = spec.sources ?? []
  const byRole = {}
  for (const s of sources) byRole[s.role] = s
  for (const role of ["map", "reduce"]) {
    if (!byRole[role]) { diagnostics.push({ kind: "signature", message: `缺 ${role} 方法片段（\`\`\`java ${role}）` }) }
  }
  for (const s of sources) {
    const expect = expectOf(s.role, job.types)
    if (!expect) continue                     // driver 片段等非覆写角色不校验
    const code = norm(s.code)
    if (!/@Override/.test(code)) {
      diagnostics.push({
        kind: "signature",
        message: `${s.role} 片段缺 @Override——漏写时签名若再写错，javac 会当新方法放行（编译通过、跑空结果）`,
      })
      continue
    }
    if (!code.includes(norm(expect.signature))) {
      diagnostics.push({
        kind: "signature",
        message: `${s.role} 方法签名应为 \`${expect.signature}\`——形参类型须与 mr-job.types 一致`,
      })
    }
  }
  return diagnostics
}

module.exports = { signatureCheck, expectOf }
