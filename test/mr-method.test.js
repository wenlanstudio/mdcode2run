"use strict"
/**
 * method 档（L2）验收——零依赖，`node mr-method.test.js`。
 * 签名陷阱（漏 @Override / 形参错 / 缺片段）在 validate 阶段拦——**无需 JDK**（validate
 * 先于环境解析）；真实编译提交按 MDX_MRRUN=1 门控（draft §9：四档各一份单测 + 实跑）。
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

const FM = scaffold => `---
title: t
mr-job:
  name: WordCount
  scaffold: ${scaffold}
  types:
    in: LongWritable, Text
    map-out: Text, IntWritable
    out: Text, IntWritable
  combine: reduce
  input: data/bigdata.txt
  output: out/wordcount
---

\`\`\`text demo
(LongWritable, Text) --map--> (Text, IntWritable) --reduce--> (Text, IntWritable)
\`\`\`

\`\`\`file=data/bigdata.txt
a
a b
a b c
\`\`\`

\`\`\`bash job
hadoop jar wordcount.jar WordCountMain data/bigdata.txt out/wordcount
\`\`\`
`

const MAP = `@Override
protected void map(LongWritable key, Text value, Context context) throws IOException, InterruptedException {
    String[] wordArray = value.toString().split(" ");
    IntWritable one = new IntWritable(1);
    for (String word : wordArray) {
        context.write(new Text(word), one);
    }
}`

const REDUCE = `@Override
protected void reduce(Text key, Iterable<IntWritable> values, Context context) throws IOException, InterruptedException {
    int count = 0;
    for (IntWritable val : values) {
        count += val.get();
    }
    context.write(key, new IntWritable(count));
}`

const docOf = (mapCode, reduceCode) => `${FM("method")}

\`\`\`java map
${mapCode}
\`\`\`

\`\`\`java reduce
${reduceCode}
\`\`\`
`

;(async () => {
  t("合法 method 档：validate 通过（环境无关——validate 先于环境解析）", async () => {
    const r = await runDoc(docOf(MAP, REDUCE))
    assertValidated(r)
  })

  t("L2 陷阱一：漏 @Override → validate 点名（javac 会放行的错必须这里拦）", async () => {
    const r = await runDoc(docOf(MAP.replace("@Override\n", ""), REDUCE))
    assert.strictEqual(r.ok, false)
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("缺 @Override")), JSON.stringify(r.diagnostics))
  })

  t("L2 陷阱二：形参类型写错（Text key）→ 签名比对拦截", async () => {
    const r = await runDoc(docOf(MAP.replace("LongWritable key", "Text key"), REDUCE))
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("签名应为") && d.message.includes("LongWritable")), JSON.stringify(r.diagnostics))
  })

  t("缺 reduce 方法片段 → validate 点名", async () => {
    const r = await runDoc(docOf(MAP, REDUCE).replace(/```java reduce[\s\S]*```/, "```java demo\nx\n```"))
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("缺 reduce")), JSON.stringify(r.diagnostics))
  })

  if (HAS_JDK && HAS_HADOOP && process.env.MDX_MRRUN === "1") {
    console.log("== method 档实跑（MDX_MRRUN=1）==")
    await t("run：method 档 wordcount 真实提交，输出 a/3 b/2 c/1", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-method-"))
      const r = await runDoc(docOf(MAP, REDUCE), { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 300000 })
      assert.strictEqual(r.ok, true, `失败：${JSON.stringify(r.diagnostics)}\n${(r.job?.stderr || "").slice(-1200)}`)
      const part = fs.readFileSync(path.join(r.artifacts.output, "part-r-00000"), "utf8")
      assert.ok(/a\t3/.test(part) && /b\t2/.test(part) && /c\t1/.test(part), part)
    })
  } else {
    console.log("  - 跳过 method 档实跑（需 JDK + hadoop 发行版 + MDX_MRRUN=1）")
  }

  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
