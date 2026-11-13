"use strict"
/**
 * JobSpec 契约验收（M0，docs/MR-EXECUTOR.md §4.1）——零依赖，`node mr-spec.test.js`。
 * 纯函数用例，同步全跑；校验规则以 lib/mr/spec.js 头注与草案 §4.1/§5 为准。
 */
const assert = require("assert")
const { normalizeJobSpec, specFromFrontMatter, SCAFFOLDS, MODES, SOURCE_ROLES } = require("../lib/mr/spec")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

/** 最小合法 body 档 spec，各用例在其上变异。 */
const BODY = () => ({
  id: "wordcount-basic",
  job: {
    name: "WordCount",
    types: { in: "LongWritable, Text", "map-out": "Text, IntWritable", out: "Text, IntWritable" },
    combine: "reduce",
    input: "data/bigdata.txt",
    output: "out/wordcount",
  },
  sources: [{ role: "map", code: "context.write(key, one);" }],
})

t("最小 body spec：默认值齐全（specVersion/scaffold/mode/types.in/jar/limits/golden）", () => {
  const { ok, spec, problems } = normalizeJobSpec(BODY())
  assert.ok(ok, JSON.stringify(problems))
  assert.equal(spec.specVersion, 1)
  assert.equal(spec.scaffold, "body")
  assert.equal(spec.mode, "local")
  assert.deepEqual(spec.job.types.in, ["LongWritable", "Text"])
  assert.deepEqual(spec.job.types["map-out"], ["Text", "IntWritable"])
  assert.equal(spec.job.jar, "wordcount.jar")
  assert.deepEqual(spec.job.imports, [])
  assert.deepEqual(spec.limits, { timeoutMs: 20000, maxOutputBytes: 1048576 })
  assert.equal(spec.golden, null)
  assert.deepEqual(spec.asserts, [])
  assert.deepEqual(spec.problems, undefined)     // 归一产物不带 problems 字段
})

t("types 逗号字符串与数组两种写法等价", () => {
  const a = normalizeJobSpec(BODY())
  const b = normalizeJobSpec({
    ...BODY(),
    job: { ...BODY().job, types: { in: ["LongWritable", "Text"], "map-out": ["Text", "IntWritable"], out: ["Text", "IntWritable"] } },
  })
  assert.ok(a.ok && b.ok)
  assert.deepEqual(a.spec.job.types, b.spec.job.types)
})

t("无歧义原则：未知顶层键 / job 键 / types 键 / limits 键各记 problem", () => {
  const cases = [
    [ { ...BODY(), extra: 1 }, "未知键" ],
    [ { ...BODY(), job: { ...BODY().job, driver: "x" } }, "未知 job 键" ],
    [ { ...BODY(), job: { ...BODY().job, types: { ...BODY().job.types, middle: "X" } } }, "未知 job.types 键" ],
    [ { ...BODY(), limits: { timeoutMs: 1, other: 2 } }, "未知 limits 键" ],
  ]
  for (const [input, msg] of cases) {
    const { ok, problems } = normalizeJobSpec(input)
    assert.equal(ok, false, msg)
    assert.ok(problems.some(p => p.includes(msg)), `${msg}: ${JSON.stringify(problems)}`)
  }
})

t("scaffold / mode 非法值 → problem；导出的枚举表与校验一致", () => {
  const { ok, problems } = normalizeJobSpec({ ...BODY(), scaffold: "snippet", mode: "cluster" })
  assert.equal(ok, false)
  assert.ok(problems.some(p => p.includes("scaffold")))
  assert.ok(problems.some(p => p.includes("mode")))
  assert.deepEqual(SCAFFOLDS, ["body", "method", "class", "project"])
  assert.deepEqual(MODES, ["unit", "local", "yarn"])
  assert.deepEqual(SOURCE_ROLES, ["map", "combine", "partition", "reduce", "driver"])
})

t("types 按档必填：body 缺 out / method 缺 map-out → problem；class 缺 types → 合法", () => {
  const noOut = normalizeJobSpec({ ...BODY(), scaffold: "body", job: { ...BODY().job, types: { "map-out": "Text, IntWritable" } } })
  assert.equal(noOut.ok, false)
  assert.ok(noOut.problems.some(p => p.includes("types.out")))
  const noMapOut = normalizeJobSpec({ ...BODY(), scaffold: "method", job: { ...BODY().job, types: { out: "Text, IntWritable" } } })
  assert.equal(noMapOut.ok, false)
  const klass = normalizeJobSpec({ ...BODY(), scaffold: "class", job: { name: "WordCount", input: "d.txt", output: "out/" } })
  assert.ok(klass.ok, JSON.stringify(klass.problems))
  assert.equal(klass.spec.job.types, null)
})

t("project 档：projectDir 必填、mainClass 可省（探测）；骨架词汇（name/types/…）出现即 problem；sources 须空", () => {
  const bad = normalizeJobSpec({
    id: "p", scaffold: "project",
    job: { name: "W", types: { out: "Text" }, combine: "reduce", imports: ["x.Y"], classpath: "libs/*", input: "d.txt", output: "out/" },
    sources: [{ role: "map", code: "x" }],
  })
  assert.equal(bad.ok, false)
  for (const word of ["job.types", "job.combine", "job.imports", "job.classpath", "spec.sources 须为空", "projectDir"]) {
    assert.ok(bad.problems.some(p => p.includes(word)), `${word}: ${JSON.stringify(bad.problems)}`)
  }
  const good = normalizeJobSpec({
    id: "p", scaffold: "project",
    job: { projectDir: "student-src", input: "d.txt", output: "out/" },      // mainClass 省 → 探测
    fixtures: [{ path: "d.txt", content: "a b" }],
  })
  assert.ok(good.ok, JSON.stringify(good.problems))
  assert.equal(good.spec.job.jar, "job.jar")
  assert.equal(good.spec.job.mainClass, undefined)
  const declared = normalizeJobSpec({ id: "p", scaffold: "project", job: { projectDir: "s", mainClass: "com.x.Main", input: "d", output: "o" } })
  assert.ok(declared.ok && declared.spec.job.mainClass === "com.x.Main")
  const absDir = normalizeJobSpec({ id: "p", scaffold: "project", job: { projectDir: "D:/x/s", input: "d", output: "o" } })
  assert.ok(!absDir.ok && absDir.problems.some(p => p.includes("相对路径")))
  // 课程工作区新布局：讲义在 doc/、工程是同级 code/ ⇒ 单层 ../ 放行，多层/夹带/绝对仍拒
  for (const pd of ["../code", "..\\code"]) {
    const r = normalizeJobSpec({ id: "p", scaffold: "project", job: { projectDir: pd, input: "d", output: "o" } })
    assert.ok(r.ok, `${pd}: ${JSON.stringify(r.problems)}`)
    assert.equal(r.spec.job.projectDir, pd)
  }
  for (const bad of ["../../etc", "../code/../../x", "D:/x/s", "/abs/code", "..", "../"]) {
    const r = normalizeJobSpec({ id: "p", scaffold: "project", job: { projectDir: bad, input: "d", output: "o" } })
    assert.ok(!r.ok, `projectDir 应拒：${bad}`)
  }
  const badReq = normalizeJobSpec({
    id: "p", scaffold: "project",
    job: { projectDir: "../code", input: "d", output: "o" },
    requires: ["file=../pom.xml"],
  })
  assert.ok(!badReq.ok && badReq.problems.some(p => p.includes("工程内相对路径")))
  const stray = normalizeJobSpec({ ...BODY(), job: { ...BODY().job, projectDir: "s" } })
  assert.ok(!stray.ok && stray.problems.some(p => p.includes("projectDir 仅 project 档")))
})

t("非 project 档写 mainClass → problem", () => {
  const { ok, problems } = normalizeJobSpec({ ...BODY(), job: { ...BODY().job, mainClass: "W" } })
  assert.equal(ok, false)
  assert.ok(problems.some(p => p.includes("mainClass")))
})

t("input/output 全档必填且须为章工作目录内相对路径", () => {
  const abs = normalizeJobSpec({ ...BODY(), job: { ...BODY().job, input: "D:/x/in.txt" } })
  assert.ok(!abs.ok && abs.problems.some(p => p.includes("job.input")))
  const noOut = normalizeJobSpec({ ...BODY(), job: { name: "W", types: BODY().job.types, input: "d.txt" } })
  assert.ok(!noOut.ok && noOut.problems.some(p => p.includes("job.output")))
})

t("sources 形状：role 枚举、code 必填、file 相对路径", () => {
  const badRole = normalizeJobSpec({ ...BODY(), sources: [{ role: "mapper", code: "x" }] })
  assert.ok(!badRole.ok && badRole.problems.some(p => p.includes("role")))
  const noCode = normalizeJobSpec({ ...BODY(), sources: [{ role: "map" }] })
  assert.ok(!noCode.ok && noCode.problems.some(p => p.includes("code")))
  const badFile = normalizeJobSpec({ ...BODY(), sources: [{ role: "map", code: "x", file: "/abs.java" }] })
  assert.ok(!badFile.ok && badFile.problems.some(p => p.includes("file")))
})

t("asserts：counter 恰一阈值、check-file 路径与 mode、static-rule 规则名、未知 kind", () => {
  const badCounter = normalizeJobSpec({ ...BODY(), asserts: [{ kind: "counter", name: "MAP_OUT" }] })
  assert.ok(!badCounter.ok && badCounter.problems.some(p => p.includes("恰一个阈值")))
  const twoTh = normalizeJobSpec({ ...BODY(), asserts: [{ kind: "counter", name: "M", gte: 1, eq: 2 }] })
  assert.ok(!twoTh.ok)
  const badFile = normalizeJobSpec({ ...BODY(), asserts: [{ kind: "check-file", path: "../x" }] })
  assert.ok(!badFile.ok && badFile.problems.some(p => p.includes("check-file.path")))
  const unknown = normalizeJobSpec({ ...BODY(), asserts: [{ kind: "check-code", path: "a.java" }] })
  assert.ok(!unknown.ok && unknown.problems.some(p => p.includes("未知断言 kind")))
  const noRule = normalizeJobSpec({ ...BODY(), asserts: [{ kind: "static-rule" }] })
  assert.ok(!noRule.ok && noRule.problems.some(p => p.includes("static-rule.rule")))
  const good = normalizeJobSpec({
    ...BODY(),
    asserts: [
      { kind: "match-output", run: "hadoop", stdin: "data/bigdata.txt", expected: "hadoop 4" },
      { kind: "counter", name: "MAP_OUTPUT_RECORDS", gte: 1 },
      { kind: "check-file", path: "out/wordcount/part-r-00000", mode: "absent" },
      { kind: "static-rule", rule: "forbid-system-exit" },
    ],
  })
  assert.ok(good.ok, JSON.stringify(good.problems))
  assert.equal(good.spec.asserts[2].mode, "absent")
  // 未知键也拦：counter 带 path → problem
  const extra = normalizeJobSpec({ ...BODY(), asserts: [{ kind: "counter", name: "M", gte: 1, path: "x" }] })
  assert.ok(!extra.ok && extra.problems.some(p => p.includes("未知键")))
})

t("golden：compare 默认 exact、枚举校验、content 须字符串", () => {
  const dft = normalizeJobSpec({ ...BODY(), golden: { path: "out/wordcount/part-r-00000", content: "a 3" } })
  assert.ok(dft.ok && dft.spec.golden.compare === "exact")
  const badCmp = normalizeJobSpec({ ...BODY(), golden: { path: "o/p", content: "x", compare: "fuzzy" } })
  assert.ok(!badCmp.ok && badCmp.problems.some(p => p.includes("golden.compare")))
  const sorted = normalizeJobSpec({ ...BODY(), golden: { path: "o/p", content: "a 3", compare: "sorted-lines" } })
  assert.ok(sorted.ok && sorted.spec.golden.compare === "sorted-lines")
})

t("id 必填；limits 非正数 → problem", () => {
  const noId = normalizeJobSpec({ ...BODY(), id: "" })
  assert.ok(!noId.ok && noId.problems.some(p => p.includes("id 必填")))
  const badLimit = normalizeJobSpec({ ...BODY(), limits: { timeoutMs: -1 } })
  assert.ok(!badLimit.ok && badLimit.problems.some(p => p.includes("正数")))
})

t("specFromFrontMatter：老 wordcount fm 归一——id 派生、types 字符串转数组、sources 留空", () => {
  const fm = {
    name: "WordCount",
    types: { in: "LongWritable, Text", "map-out": "Text, IntWritable", out: "Text, IntWritable" },
    combine: "reduce",
    input: "data/bigdata.txt",
    output: "out/wordcount",
    jar: "wc.jar",
    imports: ["java.util.StringTokenizer"],
  }
  const { ok, spec, problems } = specFromFrontMatter(fm)
  assert.ok(ok, JSON.stringify(problems))
  assert.equal(spec.id, "wordcount")
  assert.equal(spec.scaffold, "body")
  assert.equal(spec.mode, "local")
  assert.equal(spec.job.jar, "wc.jar")
  assert.deepEqual(spec.job.imports, ["java.util.StringTokenizer"])
  assert.deepEqual(spec.sources, [])
  const explicit = specFromFrontMatter({ name: "W", types: { "map-out": "T, I", out: "T, I" }, input: "d", output: "o" }, { id: "custom-id" })
  assert.ok(explicit.ok && explicit.spec.id === "custom-id", JSON.stringify(explicit.problems))
  const noMapOut = specFromFrontMatter({ name: "W", types: { out: "T, I" }, input: "d", output: "o" })
  assert.ok(!noMapOut.ok && noMapOut.problems.some(p => p.includes("map-out")))
})

t("fm 顶层 scaffold/mode 直通档位与后端（M2）", () => {
  const klass = specFromFrontMatter({ name: "W", scaffold: "class", mode: "local", types: { "map-out": "T, I", out: "T, I" }, input: "d", output: "o" })
  assert.ok(klass.ok, JSON.stringify(klass.problems))
  assert.equal(klass.spec.scaffold, "class")
  assert.equal(klass.spec.mode, "local")
  assert.equal(klass.spec.job.scaffold, undefined, "scaffold 不得漏进 job")
  const badMode = specFromFrontMatter({ name: "W", scaffold: "body", mode: "cluster", types: { "map-out": "T, I", out: "T, I" }, input: "d", output: "o" })
  assert.ok(!badMode.ok && badMode.problems.some(p => p.includes("mode")))
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(failures.length ? 1 : 0)
