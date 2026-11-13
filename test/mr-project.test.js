"use strict"
/**
 * project 档（L4，目录外置）验收——零依赖，`node mr-project.test.js`。
 * 主类探测 / 入口歧义 / 目录缺失在 validate·collect 拦（无需 JDK）；真实编译提交按
 * MDX_MRRUN=1 门控。工程不进 md：mr-job.projectDir 指向文档旁的学生工程目录。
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

/** 学生工程：完整三文件（与 body 档织入产物同构、真跑验证过的实现）。 */
const STUDENT = {
  "WordCountMapper.java": `import java.io.IOException;

import org.apache.hadoop.io.IntWritable;
import org.apache.hadoop.io.LongWritable;
import org.apache.hadoop.io.Text;
import org.apache.hadoop.mapreduce.Mapper;

public class WordCountMapper extends Mapper<LongWritable, Text, Text, IntWritable> {
    @Override
    protected void map(LongWritable key, Text value, Context context) throws IOException, InterruptedException {
        String[] wordArray = value.toString().split(" ");
        IntWritable one = new IntWritable(1);
        for (String word : wordArray) {
            context.write(new Text(word), one);
        }
    }
}
`,
  "WordCountReducer.java": `import java.io.IOException;

import org.apache.hadoop.io.IntWritable;
import org.apache.hadoop.io.Text;
import org.apache.hadoop.mapreduce.Reducer;

public class WordCountReducer extends Reducer<Text, IntWritable, Text, IntWritable> {
    @Override
    protected void reduce(Text key, Iterable<IntWritable> values, Context context) throws IOException, InterruptedException {
        int count = 0;
        for (IntWritable val : values) {
            count += val.get();
        }
        context.write(key, new IntWritable(count));
    }
}
`,
  "WordCountMain.java": `import org.apache.hadoop.conf.Configuration;
import org.apache.hadoop.fs.Path;
import org.apache.hadoop.io.IntWritable;
import org.apache.hadoop.io.Text;
import org.apache.hadoop.mapreduce.Job;
import org.apache.hadoop.mapreduce.lib.input.FileInputFormat;
import org.apache.hadoop.mapreduce.lib.input.TextInputFormat;
import org.apache.hadoop.mapreduce.lib.output.FileOutputFormat;
import org.apache.hadoop.mapreduce.lib.output.TextOutputFormat;

public class WordCountMain {
    public static void main(String[] args) throws Exception {
        Configuration conf = new Configuration();
        Job job = Job.getInstance(conf);
        job.setInputFormatClass(TextInputFormat.class);
        job.setOutputFormatClass(TextOutputFormat.class);
        job.setJarByClass(WordCountMain.class);
        job.setMapperClass(WordCountMapper.class);
        job.setReducerClass(WordCountReducer.class);
        job.setCombinerClass(WordCountReducer.class);
        job.setMapOutputKeyClass(Text.class);
        job.setMapOutputValueClass(IntWritable.class);
        job.setOutputKeyClass(Text.class);
        job.setOutputValueClass(IntWritable.class);
        FileInputFormat.setInputPaths(job, new Path(args.length > 0 ? args[0] : "data/bigdata.txt"));
        FileOutputFormat.setOutputPath(job, new Path(args.length > 1 ? args[1] : "out/wordcount"));
        job.waitForCompletion(true);
    }
}
`,
}

/** 布一个作业：tmp 下放学生工程目录 + 讲义 md；scaffold 恒 project。 */
const setup = ({ mainLine = "  mainClass: WordCountMain\n", files = STUDENT } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-proj-"))
  fs.mkdirSync(path.join(dir, "student-src"))
  for (const [name, code] of Object.entries(files)) {
    const target = path.join(dir, "student-src", name)
    fs.mkdirSync(path.dirname(target), { recursive: true })   // 带包路径的夹具（com/x/y/Z.java）
    fs.writeFileSync(target, code)
  }
  fs.mkdirSync(path.join(dir, "data"))
  fs.writeFileSync(path.join(dir, "data", "bigdata.txt"), "a\na b\na b c\n")
  const md = `---
title: t
mr-job:
  name: WordCount
  scaffold: project
${mainLine}  projectDir: student-src
  input: data/bigdata.txt
  output: out/wordcount
---

\`\`\`file=data/bigdata.txt
a
a b
a b c
\`\`\`
`
  fs.writeFileSync(path.join(dir, "wordcount.md"), md)
  return { dir, md: path.join(dir, "wordcount.md") }
}

;(async () => {
  t("主类探测：fm 不写 mainClass → 从工程里扫出唯一入口（validate 写回 w.mainClass）", async () => {
    const { md, dir } = setup({ mainLine: "" })
    const r = await runDoc(fs.readFileSync(md, "utf8"), { docDir: dir })
    assertValidated(r)
  })

  t("入口歧义：两个类带 main → validate 点名", async () => {
    const files = { ...STUDENT, "WordCountMain2.java": STUDENT["WordCountMain.java"].replaceAll("WordCountMain", "WordCountMain2") }
    const { md, dir } = setup({ mainLine: "", files })
    const r = await runDoc(fs.readFileSync(md, "utf8"), { docDir: dir })
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("入口歧义")), JSON.stringify(r.diagnostics))
  })

  t("没找主类：声明的主类不在工程里 → validate 拦", async () => {
    const { md, dir } = setup({ mainLine: "  mainClass: Nowhere\n" })
    const r = await runDoc(fs.readFileSync(md, "utf8"), { docDir: dir })
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("不在工程里")), JSON.stringify(r.diagnostics))
  })

  // 姓名包名场景：讲义写简名（WordCountMain）全班通用；多包并存时点名歧义不静默挑。
  t("简名 mainClass：带 package 的工程按类名匹配并补全包名（单包通过）", async () => {
    const pkg = "com.zhangsan.hadoop"
    const prefixed = Object.fromEntries(
      Object.entries(STUDENT).map(([n, code]) => [n, `package ${pkg};\n\n${code}`])
    )
    const { md, dir } = setup({ mainLine: "  mainClass: WordCountMain\n", files: prefixed })
    const r = await runDoc(fs.readFileSync(md, "utf8"), { docDir: dir })
    assertValidated(r)
  })

  t("简名 mainClass：同机残留两个包 → 歧义点名（不静默挑一个）", async () => {
    const mk = pkg => Object.fromEntries(
      Object.entries(STUDENT).map(([n, code]) => [`${pkg.replaceAll(".", "/")}/${n}`, `package ${pkg};\n\n${code}`])
    )
    const files = { ...mk("com.zhangsan.hadoop"), ...mk("com.lisi.hadoop") }
    const { md, dir } = setup({ mainLine: "  mainClass: WordCountMain\n", files })
    const r = await runDoc(fs.readFileSync(md, "utf8"), { docDir: dir })
    assert.strictEqual(r.stage, "validate")
    assert.ok(r.diagnostics.some(d => d.message.includes("入口歧义") && d.message.includes("com.lisi.hadoop.WordCountMain")), JSON.stringify(r.diagnostics))
  })

  t("目录缺失：projectDir 指向不存在目录 → collect 拦", async () => {
    const { md, dir } = setup()
    fs.rmSync(path.join(dir, "student-src"), { recursive: true, force: true })
    const r = await runDoc(fs.readFileSync(md, "utf8"), { docDir: dir })
    assert.strictEqual(r.stage, "collect")
    assert.ok(r.diagnostics.some(d => d.message.includes("不存在")), JSON.stringify(r.diagnostics))
  })

  if (HAS_JDK && HAS_HADOOP && process.env.MDX_MRRUN === "1") {
    console.log("== project 档实跑（MDX_MRRUN=1）==")
    await t("run：project 档 wordcount 真实提交（外部工程），输出 a/3 b/2 c/1", async () => {
      const { md, dir } = setup()
      const r = await runDoc(fs.readFileSync(md, "utf8"), { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 300000 })
      assert.strictEqual(r.ok, true, `失败：${JSON.stringify(r.diagnostics)}\n${(r.job?.stderr || "").slice(-1200)}`)
      const part = fs.readFileSync(path.join(r.artifacts.output, "part-r-00000"), "utf8")
      assert.ok(/a\t3/.test(part) && /b\t2/.test(part) && /c\t1/.test(part), part)
      assert.ok(r.artifacts.sources.includes("WordCountMain.java"), "产物清单含学生文件（相对路径）")
    })
  } else {
    console.log("  - 跳过 project 档实跑（需 JDK + hadoop 发行版 + MDX_MRRUN=1）")
  }

  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
