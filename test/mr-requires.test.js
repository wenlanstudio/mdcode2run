"use strict"
/**
 * P1 第三刀：骨架依赖前置检查（TEACHING-SPEC §3.6 / MR-EXECUTOR §11 第 6 项）。
 *
 * 全离线：project 档缺骨架时在 collect 阶段即被拦，零 JDK / 零 Hadoop。
 * 测试壳铁律：异步用例必须 await。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")
const { parseDoc, jobSpecOf } = require("../lib/mr/collect")
const { checkRequires, hasClass } = require("../lib/mr/requires")
const { specFromFrontMatter } = require("../lib/mr/spec")

let passed = 0
const failures = []
const pending = []
const t = (name, fn) => {
  const p = (async () => { await fn(); passed += 1 })().catch(e => failures.push(`${name}\n    ${e.message}`))
  pending.push(p)
}

const docOf = requires => `---
title: t
mr-job:
  scaffold: project
  name: WordCount
  mainClass: WordCountMain
  projectDir: code
  input: data/a.txt
  output: out/wc
${requires?.length ? `  requires:\n${requires.map(r => `    - ${r}`).join("\n")}\n` : ""}---

# 实验
`

const mkProject = ({ mapper = false, pom = false } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-req-"))
  const code = path.join(dir, "code")
  fs.mkdirSync(code)
  fs.writeFileSync(path.join(code, "WordCountMain.java"), "public class WordCountMain { public static void main(String[] a) {} }")
  if (mapper) fs.writeFileSync(path.join(code, "WordCountMapper.java"), "package cn.lab; public class WordCountMapper {}")
  if (pom) fs.writeFileSync(path.join(code, "pom.xml"), "<project/>")
  return { dir, code, engine: createEngine({ documentPath: path.join(dir, "lab.md"), documentDir: dir }) }
}

t("fm 解析：requires 列表 → spec.requires[{kind,value}]", () => {
  const parsed = parseDoc(docOf(["class=WordCountMapper", "file=pom.xml"]))
  const { ok, spec, problems } = jobSpecOf(parsed)
  assert.strictEqual(ok, true, JSON.stringify(problems))
  assert.deepStrictEqual(spec.requires, [
    { kind: "class", value: "WordCountMapper" },
    { kind: "file", value: "pom.xml" },
  ])
})

t("词汇封闭：未知动词 / 空值 / 路径逃逸 → problems", () => {
  const bad = specFromFrontMatter({
    scaffold: "project", name: "W", projectDir: "code", input: "a", output: "b",
    requires: ["method=reduce", "class=", "file=../outside.xml"],
  })
  assert.strictEqual(bad.ok, false)
  assert.ok(bad.problems.some(p => p.includes("class=… 或 file=…")))
  assert.ok(bad.problems.some(p => p.includes("值为空")))
  assert.ok(bad.problems.some(p => p.includes("相对路径")))
})

t("档位限制：requires 仅 project 档可写", () => {
  const bad = specFromFrontMatter({
    name: "W", input: "a", output: "b",
    types: { in: "LongWritable, Text", "map-out": "Text, IntWritable", out: "Text, IntWritable" },
    requires: ["class=WordCountMapper"],
  })
  assert.strictEqual(bad.ok, false)
  assert.ok(bad.problems.some(p => p.includes("仅 project 档")))
})

t("hasClass：姓名包名无关；只认类型声明不认引用", () => {
  const files = [{ content: "package cn.lab;\npublic class WordCountMapper extends Mapper {}" }]
  assert.strictEqual(hasClass(files, "WordCountMapper"), true)
  assert.strictEqual(hasClass(files, "Mapper"), false, "extends 的父类不算本工程声明的类型")
  assert.strictEqual(hasClass([{ content: "new WordCountMapper();" }], "WordCountMapper"), false)
})

t("checkRequires：class 从已收集 .java 查，file 从工程目录查（exists 可注入）", () => {
  const requires = [{ kind: "class", value: "X" }, { kind: "file", value: "pom.xml" }]
  const files = [{ content: "class X {}" }]
  assert.deepStrictEqual(checkRequires(requires, { files, dir: "D:/p", exists: () => true }), [])
  const problems = checkRequires(requires, { files: [], dir: "D:/p", exists: () => false })
  assert.strictEqual(problems.length, 2)
  assert.ok(problems.every(p => p.includes("实验 1")))
})

t("runDocument：骨架缺失 → stage=collect + requires 诊断，不进编译", async () => {
  const { dir, engine } = mkProject()
  const r = await engine.runDocument(docOf(["class=WordCountMapper", "file=pom.xml"]), { docDir: dir })
  assert.strictEqual(r.stage, "collect")
  assert.strictEqual(r.ok, false)
  assert.strictEqual(r.diagnostics.filter(d => d.kind === "requires").length, 2)
  assert.ok(r.diagnostics.every(d => d.message.includes("请回到实验 1")))
  assert.strictEqual(r.artifacts.workdir, undefined, "没进 execute（连沙箱都没建）")
})

t("runDocument：骨架齐备 → 无 requires 诊断（继续进管线）", async () => {
  const { dir, engine } = mkProject({ mapper: true, pom: true })
  const r = await engine.runDocument(docOf(["class=WordCountMapper", "file=pom.xml"]), { docDir: dir })
  assert.strictEqual(r.diagnostics.some(d => d.kind === "requires"), false, JSON.stringify(r.diagnostics))
  assert.notStrictEqual(r.stage, "collect", "已越过前置检查")
})

t("无 requires 声明：行为与改造前一致（不额外拦）", async () => {
  const { dir, engine } = mkProject()
  const r = await engine.runDocument(docOf([]), { docDir: dir })
  assert.strictEqual(r.diagnostics.some(d => d.kind === "requires"), false)
})

;(async () => {
  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
