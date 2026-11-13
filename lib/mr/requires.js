"use strict"
/**
 * 骨架依赖前置检查（TEACHING-SPEC §3.6 / MR-EXECUTOR §11 第 6 项）。
 *
 * 实验 1 由学生自己创建工程骨架（目录、pom、包结构、第一批类）；实验 2+ 骨架固定，
 * 讲义用 `requires: [class=…, file=…]` 显式声明依赖。runDoc 在 collect 之后、
 * execute 之前精确检查：缺失即人话诊断，**不进编译提交**。
 *
 * 只查存在性这个事实：class= 扫已收集的 .java 源码里有没有声明该类型（姓名包名
 * 无关），file= 查工程目录里有没有该相对路径。不比对代码内容、不比对 md 文本。
 */
const fs = require("fs")
const path = require("path")

const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** 类名在任一 .java 里声明过（class/interface/enum/record 都算「类型骨架」）。 */
const hasClass = (files, name) => {
  const re = new RegExp(`\\b(?:class|interface|enum|record)\\s+${escapeRe(name)}\\b`)
  return (files ?? []).some(f => re.test(String(f?.content ?? "")))
}

/**
 * @param {Array<{kind: "class"|"file", value: string}>} requires spec.requires
 * @param {object} ctx { files?: {content}[], dir?: string, exists?: (abs) => boolean }
 * @returns {string[]} 人话诊断（空数组 = 骨架齐备）
 */
const checkRequires = (requires, { files = [], dir = "", exists = fs.existsSync } = {}) => {
  const problems = []
  for (const r of requires ?? []) {
    let found = false
    if (r.kind === "class") found = hasClass(files, r.value)
    else if (r.kind === "file") found = dir ? !!exists(path.resolve(dir, r.value)) : false
    if (!found) problems.push(`工程缺少 ${r.value}（实验 1 的骨架）——请回到实验 1 完成初始化`)
  }
  return problems
}

module.exports = { checkRequires, hasClass }
