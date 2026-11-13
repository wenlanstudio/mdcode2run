"use strict"
/**
 * unit 后端（M3）验收——`node mr-unit.test.js`。
 * unit = Context stub 直调 map/reduce：不出 jar、不碰 winutils、无 Hadoop 运行时——
 * 只要 JDK + hadoop 客户端 jar（编译 API 用）就能秒级跑通，无需 MDX_MRRUN。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { runDoc } = require("../lib/mr")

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

const DOC = `---
title: t
mr-job:
  name: WordCount
  mode: unit
  types:
    in: LongWritable, Text
    map-out: Text, IntWritable
    out: Text, IntWritable
  combine: reduce
  input: data/bigdata.txt
  output: out/wordcount
  golden:
    path: out/wordcount/part-r-00000
    content: "a\\t3\\nb\\t2\\nc\\t1"
    compare: sorted-lines
  asserts:
    - kind=match-output
    - kind=check-file path=src/WordCountMapper.java
---

\`\`\`file=data/bigdata.txt
a
a b
a b c
\`\`\`

\`\`\`java map
String[] wordArray = value.toString().split(" ");
IntWritable one = new IntWritable(1);
for (String word : wordArray) {
    context.write(new Text(word), one);
}
\`\`\`

\`\`\`java reduce
int count = 0;
for (IntWritable value : values) {
    count += value.get();
}
context.write(key, new IntWritable(count));
\`\`\`
`

;(async () => {
  // 复现用例（M5c 后修）：完整类写法把 Text/IntWritable 当**类字段复用**是标准写法
  //（真实 Hadoop 的 context.write 会序列化）。unit stub 若存引用，后写覆盖先写，
  // 词全变成最后一个——本用例钉死 stub 的序列化语义（clone 后再存）。
  const CLASS_DOC = `---
title: t
mr-job:
  name: WordCount
  scaffold: class
  mode: unit
  types:
    in: LongWritable, Text
    map-out: Text, IntWritable
    out: Text, IntWritable
  combine: reduce
  input: data/bigdata.txt
  output: out/wordcount
  golden:
    path: out/wordcount/part-r-00000
    content: "a\\t3\\nb\\t2\\nc\\t1"
    compare: sorted-lines
  asserts:
    - kind=match-output
---

\`\`\`file=data/bigdata.txt
a
a b
a b c
\`\`\`

\`\`\`java map
import java.util.StringTokenizer;

import org.apache.hadoop.io.IntWritable;
import org.apache.hadoop.io.LongWritable;
import org.apache.hadoop.io.Text;
import org.apache.hadoop.mapreduce.Mapper;

public class WordCountMapper extends Mapper<LongWritable, Text, Text, IntWritable> {
    private final Text word = new Text();
    private final IntWritable one = new IntWritable(1);

    @Override
    protected void map(LongWritable key, Text value, Context context) throws IOException, InterruptedException {
        StringTokenizer itr = new StringTokenizer(value.toString());
        while (itr.hasMoreTokens()) {
            word.set(itr.nextToken());
            context.write(word, one);
        }
    }
}
\`\`\`

\`\`\`java reduce
import org.apache.hadoop.io.IntWritable;
import org.apache.hadoop.io.Text;
import org.apache.hadoop.mapreduce.Reducer;

public class WordCountReducer extends Reducer<Text, IntWritable, Text, IntWritable> {
    @Override
    protected void reduce(Text key, Iterable<IntWritable> values, Context context) throws IOException, InterruptedException {
        int sum = 0;
        for (IntWritable val : values) {
            sum += val.get();
        }
        context.write(key, new IntWritable(sum));
    }
}
\`\`\`
`

  t("mode=yarn → 如实报未实现（submit 阶段，M6）", async () => {
    const md = DOC.replace("mode: unit", "mode: yarn")
    const r = await runDoc(md, { hadoopHome: HADOOP_DEFAULT })
    assert.strictEqual(r.stage, "submit")
    assert.ok(r.diagnostics.some(d => d.message.includes("尚未实现")), JSON.stringify(r.diagnostics))
  })

  if (!HAS_JDK || !HAS_HADOOP) {
    console.log("  - 跳过 unit 实跑（需 JDK + hadoop 客户端 jar）")
  } else {
    console.log("== unit 后端实跑（无需 winutils / MDX_MRRUN）==")
    await t("unit：stub 直调 map→combine→reduce，落 part-r-00000 = a/3 b/2 c/1，golden 断言过", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-unit-"))
      const r = await runDoc(DOC, { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 120000 })
      assert.strictEqual(r.ok, true, `失败：${JSON.stringify(r.diagnostics)}\n${(r.job?.stderr || "").slice(-1200)}`)
      const part = fs.readFileSync(path.join(r.artifacts.output, "part-r-00000"), "utf8")
      assert.ok(/a\t3/.test(part) && /b\t2/.test(part) && /c\t1/.test(part), part)
      assert.deepStrictEqual(r.asserts.map(a => [a.kind, a.passed]), [["match-output", true], ["check-file", true]])
      assert.ok(r.artifacts.jar === null || r.artifacts.jar === undefined, "unit 不出 jar")
      assert.deepStrictEqual(r.job.counters, {}, "unit 无 counter（只报事实）")
    })

    await t("unit：golden 不符 → stage=assert，记录照收", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-unit-"))
      const r = await runDoc(DOC.replace("content: \"a\\t3\\nb\\t2\\nc\\t1\"", "content: \"a\\t9\""), { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 120000 })
      assert.strictEqual(r.ok, false)
      assert.strictEqual(r.stage, "assert")
      assert.deepStrictEqual(r.asserts.map(a => a.passed), [false, true])
      assert.ok(r.asserts[0].actual.includes("a\t3"), "actual 带真实输出")
    })

    await t("unit：完整类档 + 字段复用（write 须序列化语义）→ a/3 b/2 c/1", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-unit-"))
      const r = await runDoc(CLASS_DOC, { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 120000 })
      assert.strictEqual(r.ok, true, `失败：${JSON.stringify(r.diagnostics)}\n${(r.job?.stderr || "").slice(-900)}`)
      const part = fs.readFileSync(path.join(r.artifacts.output, "part-r-00000"), "utf8")
      assert.ok(/a\t3/.test(part) && /b\t2/.test(part) && /c\t1/.test(part), part)
    })

    await t("unit：class 档省 types（从 extends 泛型回读）→ 照跑 a/3 b/2 c/1", async () => {
      const noTypes = CLASS_DOC.replace(/  types:\n    in: LongWritable, Text\n    map-out: Text, IntWritable\n    out: Text, IntWritable\n/, "")
      assert.ok(!noTypes.includes("types:"), "夹具应已删掉 types")
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-unit-"))
      const r = await runDoc(noTypes, { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 120000 })
      assert.strictEqual(r.ok, true, `失败：${JSON.stringify(r.diagnostics)}\n${(r.job?.stderr || "").slice(-900)}`)
      const part = fs.readFileSync(path.join(r.artifacts.output, "part-r-00000"), "utf8")
      assert.ok(/a\t3/.test(part) && /b\t2/.test(part) && /c\t1/.test(part), part)
    })

    await t("project 档 + unit → 如实报无 stub 可织", async () => {
      const md = `---\nmr-job:\n  name: Mini\n  scaffold: project\n  mode: unit\n  projectDir: student-src\n  input: d.txt\n  output: o\n---\n`
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-unit-"))
      fs.mkdirSync(path.join(dir, "student-src"))
      fs.writeFileSync(path.join(dir, "student-src", "Main.java"), "public class Main { public static void main(String[] a) {} }\n")
      const r = await runDoc(md, { docDir: dir })
      assert.strictEqual(r.stage, "submit")
      assert.ok(r.diagnostics.some(d => d.message.includes("无 stub 对象可织")), JSON.stringify(r.diagnostics))
    })
  }

  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
