"use strict"
/**
 * validate 分派（MR-EXECUTOR §6：scaffolds 之后、workdir/build 之前的静态校验）。
 * 失败早退，RunReport.stage = "validate"。诊断 kind：signature / shape。
 */
const { signatureCheck } = require("./signature")
const { classShapeCheck, projectCheck } = require("./class-shape")

/**
 * @returns {{kind, message}[]} 诊断（空 = 通过）；project 档通过时 w.mainClass 已解析
 */
const validateFor = (spec, w) => {
  if (spec.scaffold === "method") return signatureCheck(spec)
  if (spec.scaffold === "class") return classShapeCheck(spec)
  if (spec.scaffold === "project") return projectCheck(spec, w)
  return []                                        // body 的形状校验在织入器内（M1 起的安排）
}

module.exports = { validateFor }
