"use strict"
/**
 * method 档适配器（L2：学生交完整方法）——JobSpec → WovenSources（MR-EXECUTOR §5）。
 *
 * 骨架生成类壳 + import + Driver；学生的**整段方法**（@Override + 签名 + 体）嵌进类体
 * （4 空格缩进，片段顶格写）。签名/形参/@Override 的语义校验在 validate/signature.js
 * （L2 陷阱：漏 @Override 且签名写错 → javac 当新方法放行，必须静态比对）。
 * types 形状校验与 body 档同款（驱动下标访问靠它成立）。
 */
const { newFile, ioImports, HEADER, fragRows, mainFile, stageShapes } = require("./skeleton")
const { IDENT } = require("./body")

const methodFile = ({ cls, base, generics, src, block, extraImports, withIOException }) => {
  const f = newFile()
  f.gen(HEADER)
  f.gen("")
  if (withIOException) f.gen("import java.io.IOException;")
  f.gen("")
  for (const imp of ioImports([generics])) f.gen(imp)
  f.gen(`import org.apache.hadoop.mapreduce.${base};`)
  for (const imp of [...new Set(extraImports)].sort()) f.gen(`import ${imp};`)
  f.gen("")
  f.gen(`public class ${cls} extends ${base}<${generics.join(", ")}> {`)
  f.gen("")
  const rows = fragRows(block)
  rows.forEach((_, i) => f.frag(src, rows, i, "    "))
  f.gen(`}`)
  return f.done()
}

/**
 * 织入 method 档。返回形状与 weaveBody 同构（WovenSources 接缝）。
 */
const weaveMethod = spec => {
  const problems = []
  const job = spec.job ?? {}

  const stage = {}
  for (const s of spec.sources ?? []) {
    if (stage[s.role]) problems.push(`${s.role} 片段重复——一文档一作业，每阶段一个片段`)
    else stage[s.role] = s
  }
  const name = String(job.name ?? "").trim()
  if (!IDENT.test(name)) problems.push(`mr-job.name 须为大写字母开头的类名：“${name || "(缺)"}”`)
  const types = {}
  for (const [key, what] of [["in", "map 输入"], ["map-out", "map 输出"], ["out", "最终输出"]]) {
    const t = job.types?.[key]
    if (Array.isArray(t) && t.length === 2 && t.every(x => IDENT.test(x))) types[key] = t
    else problems.push(`mr-job.types.${key}（${what}）须为“两个 Writable 类型，逗号分隔”`)
  }
  const combine = job.combine || ""
  if (stage.combine && combine) problems.push("java combine 片段与 mr-job.combine: reduce 冲突——独立 combiner 与复用二选一")

  if (problems.length || !types.in || !types["map-out"] || !types.out) {
    return { ok: false, problems }
  }

  const extraImports = job.imports ?? []
  const files = {}
  const cls = {
    mapper: `${name}Mapper`,
    reducer: `${name}Reducer`,
    combiner: combine ? `${name}Reducer` : (stage.combine ? `${name}Combiner` : null),
    partitioner: stage.partition ? `${name}Partitioner` : null,
  }
  const shapes = stageShapes(types)
  // map/reduce/combine 的覆写可声明 throws → 生成 IOException import（学生没用到也无害）；
  // partition 父类不声明受检异常，同 body 档不注入
  const withIOException = { map: true, reduce: true, combine: true, partition: false }
  const clsKey = { map: "mapper", reduce: "reducer", combine: "combiner", partition: "partitioner" }
  for (const role of ["map", "reduce", "combine", "partition"]) {
    if (!stage[role]) continue
    const c = cls[clsKey[role]]
    files[`${c}.java`] = methodFile({
      cls: c, base: shapes[role].base, generics: shapes[role].generics,
      src: role, block: stage[role], extraImports, withIOException: withIOException[role],
    })
  }
  files[`${name}Main.java`] = mainFile({ name, stageClasses: cls, types, input: job.input, output: job.output, driverBlock: stage.driver, extraImports })

  return {
    ok: true, problems, name,
    jar: job.jar, mainClass: `${name}Main`, input: job.input, output: job.output,
    classpath: job.classpath ?? "", files,
  }
}

module.exports = { weaveMethod, methodFile }
