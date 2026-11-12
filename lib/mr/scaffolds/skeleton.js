"use strict"
/**
 * 骨架底座——织入生成的公共原语（MR-EXECUTOR §3 scaffolds/skeleton.js）。
 *
 * 职责边界：lineMap 记账（每行入 lines、来源入 map）、io import 推导、生成文件头、
 * 驱动 <Name>Main 的生成（默认十行配置 / driver 片段包裹两分支）。
 * 阶段类（Mapper/Reducer/…）的拼装是 scaffolds/body.js 的知识，不在这。
 */

/** lineMap 原语：每行入 lines，来源入 map（src = "gen" 或片段阶段名）。
 *  不变量：done().code.split("\n").length === done().lineMap.length。 */
const newFile = () => {
  const f = { lines: [], map: [] }
  f.gen = text => { f.lines.push(text); f.map.push({ src: "gen", line: null }) }
  f.frag = (src, rows, i) => { f.lines.push("        " + rows[i]); f.map.push({ src, line: i + 1 }) }
  f.done = () => ({ code: f.lines.join("\n"), lineMap: f.map })
  return f
}

const ioImports = types => [...new Set(types.flat())].sort()
  .map(t => `import org.apache.hadoop.io.${t};`)

const HEADER = "// 本文件由讲义织入生成（md 文档是唯一真源）——不要手改，下次运行会被覆盖。"

/** 片段正文按行织入；\r\n 归一由调用方保证（parseFences 已按行切）。 */
const fragRows = block => String(block?.code ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")

/**
 * 驱动：<Name>Main。默认由骨架生成（配置顺序对齐教材步骤四）；文档写了
 * `java driver` 片段时改为包裹片段（教驱动本身的课），骨架只提供类壳与 main 签名。
 */
const mainFile = ({ name, stageClasses, types, input, output, driverBlock, extraImports }) => {
  const f = newFile()
  f.gen(HEADER)
  f.gen("")
  f.gen("import org.apache.hadoop.conf.Configuration;")
  f.gen("import org.apache.hadoop.fs.Path;")
  for (const imp of ioImports([types.in, types["map-out"], types.out])) f.gen(imp)
  f.gen("import org.apache.hadoop.mapreduce.Job;")
  f.gen("import org.apache.hadoop.mapreduce.lib.input.FileInputFormat;")
  f.gen("import org.apache.hadoop.mapreduce.lib.input.TextInputFormat;")
  f.gen("import org.apache.hadoop.mapreduce.lib.output.FileOutputFormat;")
  f.gen("import org.apache.hadoop.mapreduce.lib.output.TextOutputFormat;")
  for (const imp of [...new Set(extraImports)].sort()) f.gen(`import ${imp};`)
  f.gen("")
  f.gen(`public class ${name}Main {`)
  f.gen("")
  f.gen("    public static void main(String[] args) throws Exception {")
  if (driverBlock) {
    const rows = fragRows(driverBlock)
    rows.forEach((_, i) => {
      const text = "        " + rows[i]
      f.lines.push(text)
      f.map.push({ src: "driver", line: i + 1 })
    })
  } else {
    const sc = stageClasses
    f.gen("        Configuration conf = new Configuration();")
    f.gen("        Job job = Job.getInstance(conf);")
    f.gen("")
    f.gen("        job.setInputFormatClass(TextInputFormat.class);")
    f.gen("        job.setOutputFormatClass(TextOutputFormat.class);")
    f.gen("")
    f.gen(`        job.setJarByClass(${name}Main.class);`)
    f.gen(`        job.setMapperClass(${sc.mapper}.class);`)
    f.gen(`        job.setReducerClass(${sc.reducer}.class);`)
    if (sc.combiner) f.gen(`        job.setCombinerClass(${sc.combiner}.class);`)
    if (sc.partitioner) f.gen(`        job.setPartitionerClass(${sc.partitioner}.class);`)
    f.gen("")
    f.gen(`        job.setMapOutputKeyClass(${types["map-out"][0]}.class);`)
    f.gen(`        job.setMapOutputValueClass(${types["map-out"][1]}.class);`)
    f.gen("")
    f.gen(`        job.setOutputKeyClass(${types.out[0]}.class);`)
    f.gen(`        job.setOutputValueClass(${types.out[1]}.class);`)
    f.gen("")
    f.gen(`        FileInputFormat.setInputPaths(job, new Path(args.length > 0 ? args[0] : "${input}"));`)
    f.gen(`        FileOutputFormat.setOutputPath(job, new Path(args.length > 1 ? args[1] : "${output}"));`)
    f.gen("")
    f.gen("        job.waitForCompletion(true);")
  }
  f.gen("    }")
  f.gen("")
  f.gen("}")
  return f.done()
}

module.exports = { newFile, ioImports, HEADER, fragRows, mainFile }
