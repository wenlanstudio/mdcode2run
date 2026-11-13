"use strict"
/**
 * class 档适配器（L3：学生交完整类）——JobSpec → WovenSources（MR-EXECUTOR §5）。
 *
 * 学生写完整 `public class XxxMapper extends Mapper<...>`（顶格、禁 package、
 * import 可省——骨架生成超集，重复 import 在 Java 里合法）；骨架补 import、生成
 * Driver；形状校验（类名契约/extends/泛型/缺类）在 validate/class-shape.js。
 * types 缺位（M0 回读弱化）时：从学生类提取泛型推 import、交叉核对 Mapper 出对 ===
 * Reducer 入对，Driver 省略六个类型行（框架从泛型反射推断）。
 */
const { newFile, ioImports, HEADER, fragRows, mainFile } = require("./skeleton")
const { IDENT } = require("./body")

const classFile = ({ ioTypes, bases, src, block, extraImports }) => {
  const f = newFile()
  f.gen(HEADER)
  f.gen("")
  f.gen("import java.io.IOException;")           // 覆写可声明 throws；未用到也只是冗余 import
  f.gen("")
  for (const imp of ioImports([ioTypes])) f.gen(imp)
  for (const base of [...new Set(bases)].sort()) f.gen(`import org.apache.hadoop.mapreduce.${base};`)
  for (const imp of [...new Set(extraImports)].sort()) f.gen(`import ${imp};`)
  f.gen("")
  const rows = fragRows(block)
  rows.forEach((_, i) => f.frag(src, rows, i, ""))   // 学生完整类顶格嵌入（lineMap：文件级）
  return f.done()
}

/** 学生类上的泛型回读：extends Mapper<A, B, C, D> → ["A","B","C","D"]。 */
const extractGenerics = code => {
  const m = /extends\s+(?:Mapper|Reducer|Partitioner)\s*<\s*([^>]+?)\s*>/.exec(String(code ?? ""))
  return m ? m[1].split(",").map(s => s.trim()).filter(Boolean) : []
}

const BASES = { map: "Mapper", reduce: "Reducer", combine: "Reducer", partition: "Partitioner" }

/**
 * 织入 class 档。返回形状与 weaveBody 同构（WovenSources 接缝）。
 */
const weaveClass = spec => {
  const problems = []
  const job = spec.job ?? {}

  const stage = {}
  for (const s of spec.sources ?? []) {
    if (stage[s.role]) problems.push(`${s.role} 片段重复——一文档一作业，每阶段一个片段`)
    else stage[s.role] = s
  }
  const name = String(job.name ?? "").trim()
  if (!IDENT.test(name)) problems.push(`mr-job.name 须为大写字母开头的类名：“${name || "(缺)"}”`)
  const combine = job.combine || ""
  if (stage.combine && combine) problems.push("java combine 片段与 mr-job.combine: reduce 冲突——独立 combiner 与复用二选一")
  if (problems.length) return { ok: false, problems }

  // types：在场用声明（map-out 须两槽）；缺位回读（交叉核对在 extract 后做）
  let types = job.types ?? null
  if (types && (!Array.isArray(types["map-out"]) || types["map-out"].length !== 2)) {
    return { ok: false, problems: ["mr-job.types.map-out 须为“两个 Writable 类型，逗号分隔”"] }
  }

  const cls = {
    mapper: `${name}Mapper`,
    reducer: `${name}Reducer`,
    combiner: combine ? `${name}Reducer` : (stage.combine ? `${name}Combiner` : null),
    partitioner: stage.partition ? `${name}Partitioner` : null,
  }
  const ioTypes = new Set()
  const bases = new Set()
  if (types) {
    for (const role of ["map", "reduce", "combine", "partition"]) {
      if (!stage[role]) continue
      const generics = {
        map: [...types.in, ...types["map-out"]],
        reduce: [...types["map-out"], ...types.out],
        combine: [...types["map-out"], ...types["map-out"]],
        partition: [...types["map-out"]],
      }[role]
      for (const g of generics) ioTypes.add(g)
      bases.add(BASES[role])
    }
  } else {
    for (const role of ["map", "reduce", "combine", "partition"]) {
      if (!stage[role]) continue
      for (const g of extractGenerics(stage[role].code)) ioTypes.add(g)
      bases.add(BASES[role])
    }
    if (stage.map && stage.reduce) {
      const mapG = extractGenerics(stage.map.code)
      const reduceG = extractGenerics(stage.reduce.code)
      const mapOut = mapG.slice(2)
      const reduceIn = reduceG.slice(0, 2)
      if (mapOut.length === 2 && reduceIn.length === 2 && (mapOut[0] !== reduceIn[0] || mapOut[1] !== reduceIn[1])) {
        return { ok: false, problems: [`Mapper 输出泛型（${mapOut.join(", ")}）与 Reducer 输入泛型（${reduceIn.join(", ")}）不一致——类型一致性靠构造`] }
      }
      // 回读结果**回填** types：Driver 的省略决策与 unit 后端的 stub 泛型都靠它
      if (mapG.length === 4 && reduceG.length === 4) {
        types = { in: mapG.slice(0, 2), "map-out": mapOut, out: reduceG.slice(2) }
      }
    }
  }

  const extraImports = job.imports ?? []
  const files = {}
  const clsKey = { map: "mapper", reduce: "reducer", combine: "combiner", partition: "partitioner" }
  for (const role of ["map", "reduce", "combine", "partition"]) {
    if (!stage[role]) continue
    const c = cls[clsKey[role]]
    files[`${c}.java`] = classFile({ ioTypes: [...ioTypes], bases: [...bases], src: role, block: stage[role], extraImports })
  }
  files[`${name}Main.java`] = mainFile({
    name, stageClasses: cls, types, ioTypes: [...ioTypes],
    input: job.input, output: job.output, driverBlock: stage.driver, extraImports,
  })

  return {
    ok: true, problems, name,
    // types：声明值或回读值都回传——unit 后端靠它生成 stub 泛型，宿主诊断也可用
    types,
    jar: job.jar, mainClass: `${name}Main`, input: job.input, output: job.output,
    classpath: job.classpath ?? "", files,
  }
}

module.exports = { weaveClass, extractGenerics }
