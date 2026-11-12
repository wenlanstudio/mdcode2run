"use strict"
/**
 * body 档适配器（L1：学生只写方法体）——JobSpec → WovenSources（MR-EXECUTOR §4.2/§5）。
 *
 * 职责边界：消费 spec.job + spec.sources，织入 Mapper/Reducer/[Combiner]/[Partitioner]/
 * Main 五个文件。词汇/必填校验归 spec.js（collect 层已拦），这里管**骨架消费的形状**：
 * 类名 IDENT、每个泛型槽恰两个 Writable——生成 setMapOutputKeyClass(types[0]) 这类
 * 下标访问靠它成立。返回形状刻意与原型 weave() 同构（WovenSources 接缝，§4.2）。
 *
 * 类型一致性不靠检查、靠构造：map 的输出类型与 reduce 的输入类型读的是同一份
 * types.map-out，想不一致都难；片段逻辑对不对交给 javac，报错经 remap 回映。
 */
const { newFile, ioImports, HEADER, fragRows, mainFile } = require("./skeleton")

const IDENT = /^[A-Z][A-Za-z0-9_]*$/

/**
 * 阶段骨架：public class <Name><Stage> extends <base><...> { 方法签名 { 片段 } }
 * 片段形参命名是协议的一部分：map → key/value/context，reduce/combiner →
 * key/values/context，partition → key/value/numPartitions。
 * @param throwsClause 覆写方法的 throws 子句。Partitioner.getPartition 的父类不声明
 *   受检异常，覆写不能再加宽——map/reduce/combiner 声明，partition 不声明。
 */
const stageFile = ({ cls, base, generics, signature, throwsClause = "            throws IOException, InterruptedException {", src, block, extraImports = [] }) => {
  const f = newFile()
  f.gen(HEADER)
  f.gen("")
  if (throwsClause) f.gen("import java.io.IOException;")
  f.gen("")
  for (const imp of ioImports([generics])) f.gen(imp)
  f.gen(`import org.apache.hadoop.mapreduce.${base};`)
  for (const imp of [...new Set(extraImports)].sort()) f.gen(`import ${imp};`)
  f.gen("")
  f.gen(`public class ${cls} extends ${base}<${generics.join(", ")}> {`)
  f.gen("")
  f.gen(`    @Override`)
  f.gen(`    ${signature}`)
  f.gen(throwsClause || "        {")
  const rows = fragRows(block)
  rows.forEach((_, i) => f.frag(src, rows, i))
  f.gen(`    }`)
  f.gen("")
  f.gen(`}`)
  return f.done()
}

/**
 * 织入 body 档。problems 非空时 fail-closed：宁可拒绝执行，不猜作者意图。
 * @param {object} spec JobSpec（sources 由 collect 注入；直调 execute 的调用方自行保证）
 * @returns {{ok, problems, name?, jar?, mainClass?, input?, output?, classpath?,
 *            files?: Record<string, {code, lineMap}>}}
 */
const weaveBody = spec => {
  const problems = []
  const job = spec.job ?? {}

  // ── 片段清点（直调防线的重复检查；runDoc 路径重复片段在 collect 已带行号点名）──
  const stage = {}
  for (const s of spec.sources ?? []) {
    if (stage[s.role]) problems.push(`${s.role} 片段重复——一文档一作业，每阶段一个片段`)
    else stage[s.role] = s
  }
  if (!stage.map) problems.push("缺 map 片段（```java map）")
  if (!stage.reduce) problems.push("缺 reduce 片段（```java reduce）")

  // ── 骨架消费的形状校验（spec 层只管词汇与在场，Java 形状在这里成立）──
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

  // ── 生成 ──
  const extraImports = job.imports ?? []
  const files = {}
  const cls = {
    mapper: `${name}Mapper`,
    reducer: `${name}Reducer`,
    combiner: combine ? `${name}Reducer` : (stage.combine ? `${name}Combiner` : null),
    partitioner: stage.partition ? `${name}Partitioner` : null,
  }
  files[`${cls.mapper}.java`] = stageFile({
    cls: cls.mapper, base: "Mapper", generics: [...types.in, ...types["map-out"]],
    signature: `protected void map(${types.in[0]} key, ${types.in[1]} value, Context context)`,
    src: "map", block: stage.map, extraImports,
  })
  files[`${cls.reducer}.java`] = stageFile({
    cls: cls.reducer, base: "Reducer", generics: [...types["map-out"], ...types.out],
    signature: `protected void reduce(${types["map-out"][0]} key, Iterable<${types["map-out"][1]}> values, Context context)`,
    src: "reduce", block: stage.reduce, extraImports,
  })
  if (stage.combine) {
    files[`${cls.combiner}.java`] = stageFile({
      cls: cls.combiner, base: "Reducer", generics: [...types["map-out"], ...types["map-out"]],
      signature: `protected void reduce(${types["map-out"][0]} key, Iterable<${types["map-out"][1]}> values, Context context)`,
      src: "combine", block: stage.combine, extraImports,
    })
  }
  if (stage.partition) {
    files[`${cls.partitioner}.java`] = stageFile({
      cls: cls.partitioner, base: "Partitioner", generics: [...types["map-out"]],
      signature: `public int getPartition(${types["map-out"][0]} key, ${types["map-out"][1]} value, int numPartitions)`,
      throwsClause: "", src: "partition", block: stage.partition, extraImports,
    })
  }
  files[`${name}Main.java`] = mainFile({ name, stageClasses: cls, types, input: job.input, output: job.output, driverBlock: stage.driver, extraImports })

  return {
    ok: true, problems, name,
    jar: job.jar, mainClass: `${name}Main`, input: job.input, output: job.output,
    classpath: job.classpath ?? "", files,
  }
}

module.exports = { weaveBody, stageFile, IDENT }
