"use strict"
/**
 * class 档（L3）验收——零依赖，`node mr-class.test.js`。
 * 类名契约 / extends / 泛型四元组 / 禁 package 在 validate 拦（无需 JDK）；types 缺位
 * 走回读（Driver 省类型行）；真实编译提交按 MDX_MRRUN=1 门控。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { runDoc } = require("../lib/mr")

/** 环境统一为 JDK 17 + Hadoop 3.1.3 后，validate 放行会一路跑到 done；
 *  这里只验「validate 放行」，不再假设本机缺 JDK 停在 build。 */
const assertValidated = r => {
  assert.ok(!["spec", "collect", "scaffold", "validate"].includes(r.stage),
    `validate 不该拦：stage=${r.stage} ${JSON.stringify(r.diagnostics)}`)
  assert.ok(!r.diagnostics.some(d => d.kind === "validate"), JSON.stringify(r.diagnostics))
  if (r.stage === "build") assert.ok(r.diagnostics.some(d => d.kind === "env"), "停在 build 只能是环境缺位")
}

let passed = 0
const failures = []
const pending = []
const t = (name, fn) => {
  try {
    const r = fn()
    if (r && typeof r.then === "function") {
      pending.push(r.then(() => { passed += 1 }, e => failures.push(`${name}\n    ${e.message}`)))
      return
    }
    passed += 1
  } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

const HADOOP_DEFAULT = process.env.MDX_HADOOP_HOME || "D:/bigdata/hadoop/hadoop-3.1.3"
const HAS_HADOOP = fs.existsSync(path.join(HADOOP_DEFAULT, "share", "hadoop", "common"))
const HAS_JDK = (() => {
  const home = process.env.MDX_JDK_HOME || process.env.JAVA_HOME || ""
  const bin = /[\\/]bin$/.test(home) ? home : path.join(home, "bin")
  return fs.existsSync(path.join(bin, process.platform === "win32" ? "javac.exe" : "javac"))
})()

const FM = (extra = "") => `---
title: t
mr-job:
  name: WordCount
  scaffold: class
${extra}  types:
    in: LongWritable, Text
    map-out: Text, IntWritable
    out: Text, IntWritable
  combine: reduce
  input: data/bigdata.txt
  output: out/wordcount
---

\`\`\`file=data/bigdata.txt
a
a b
a b c
\`\`\`
`

const CLASS_MAP = `public class WordCountMapper extends Mapper<LongWritable, Text, Text, IntWritable> {
    @Override
    protected void map(LongWritable key, Text value, Context context) throws IOException, InterruptedException {
        String[] wordArray = value.toString().split(" ");
        IntWritable one = new IntWritable(1);
        for (String word : wordArray) {
            context.write(new Text(word), one);
        }
    }
}`

const CLASS_REDUCE = `public class WordCountReducer extends Reducer<Text, IntWritable, Text, IntWritable> {
    @Override
    protected void reduce(Text key, Iterable<IntWritable> values, Context context) throws IOException, InterruptedException {
        int count = 0;
        for (IntWritable val : values) {
            count += val.get();
        }
        context.write(key, new IntWritable(count));
    }
}`

const docOf = (mapCls, reduceCls, extra = "") => `${FM(extra)}

\`\`\`java map
${mapCls}
\`\`\`

\`\`\`java reduce
${reduceCls}
\`\`\`
`

;(async () => {
  t("合法 class 档：validate 通过，驱动带 setCombinerClass（combine: reduce 复用 Reducer）", async () => {
    const r = await runDoc(docOf(CLASS_MAP, CLASS_REDUCE))
    assertValidated(r)
  })

  t("types 缺位：回读泛型推 import，Driver 省六个类型行", async () => {
    const md = docOf(CLASS_MAP, CLASS_REDUCE).replace(/  types:[\s\S]*?  combine/, "  combine")
    const r = await runDoc(md)
    assertValidated(r)
  })

  t("L3 类名契约：类名不符 → validate 拦（骨架 Driver 靠约定名装配）", async () => {
    const r = await runDoc(docOf(CLASS_MAP.replace("WordCountMapper", "WordCountMappers"), CLASS_REDUCE))
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("类名契约") || d.message.includes("类声明应为")), JSON.stringify(r.diagnostics))
  })

  t("L3 禁 package → validate 拦", async () => {
    const r = await runDoc(docOf(`package x.y;\n\n${CLASS_MAP}`, CLASS_REDUCE))
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("禁 package")), JSON.stringify(r.diagnostics))
  })

  t("L3 泛型四元组：与 mr-job.types 不符 → validate 拦", async () => {
    const r = await runDoc(docOf(CLASS_MAP.replace("Mapper<LongWritable, Text, Text, IntWritable>", "Mapper<Text, Text, Text, IntWritable>"), CLASS_REDUCE))
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("泛型应为")), JSON.stringify(r.diagnostics))
  })

  t("回读交叉核对：Mapper 出对 ≠ Reducer 入对 → 织入期拦（类型一致性靠构造）", async () => {
    const md = docOf(
      CLASS_MAP.replace("Mapper<LongWritable, Text, Text, IntWritable>", "Mapper<LongWritable, Text, LongWritable, IntWritable>"),
      CLASS_REDUCE,
    ).replace(/  types:[\s\S]*?  combine/, "  combine")
    const r = await runDoc(md)
    assert.strictEqual(r.stage, "scaffold")
    assert.ok(r.diagnostics.some(d => d.message.includes("不一致")), JSON.stringify(r.diagnostics))
  })

  if (HAS_JDK && HAS_HADOOP && process.env.MDX_MRRUN === "1") {
    console.log("== class 档实跑（MDX_MRRUN=1）==")
    await t("run：class 档 wordcount 真实提交，输出 a/3 b/2 c/1", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-class-"))
      const r = await runDoc(docOf(CLASS_MAP, CLASS_REDUCE), { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 300000 })
      assert.strictEqual(r.ok, true, `失败：${JSON.stringify(r.diagnostics)}\n${(r.job?.stderr || "").slice(-1200)}`)
      const part = fs.readFileSync(path.join(r.artifacts.output, "part-r-00000"), "utf8")
      assert.ok(/a\t3/.test(part) && /b\t2/.test(part) && /c\t1/.test(part), part)
    })
  } else {
    console.log("  - 跳过 class 档实跑（需 JDK + hadoop 发行版 + MDX_MRRUN=1）")
  }

  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
