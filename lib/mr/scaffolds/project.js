"use strict"
/**
 * project 档适配器（L4：学生交完整工程，**目录外置**——2026-11-13 裁决）。
 *
 * 工程不进 md：mr-job.projectDir 指向文档旁的学生工程目录，collect.collectProjectDir
 * 收 .java 文件经 opts.projectFiles 进来。零织入：文件按相对路径原样落 src/（lineMap
 * 无——javac 诊断本身就是学生行号，不经 remap）；Driver 由学生自带，主类显式声明
 * 或探测（validate/class-shape.js L4）。类型一致性等语义全由 javac 与真实输出裁决。
 */

/**
 * @param {object} spec JobSpec（scaffold === "project"）
 * @param {{projectFiles?: {path: string, content: string}[]}} opts collectProjectDir 的产出
 * @returns WovenSources 同构：files 键为**含子目录的相对路径**
 */
const weaveProject = (spec, opts = {}) => {
  const problems = []
  const jobSpec = spec.job ?? {}
  const files = {}
  for (const f of opts.projectFiles ?? []) {
    if (files[f.path]) problems.push(`工程内文件重复：${f.path}`)
    files[f.path] = { code: f.content }
  }
  if (!Object.keys(files).length) problems.push(`工程目录里没有 .java 文件：${jobSpec.projectDir ?? "(未指定)"}`)
  if (problems.length) return { ok: false, problems }
  return {
    ok: true, problems,
    name: jobSpec.mainClass ?? "", jar: jobSpec.jar, mainClass: jobSpec.mainClass ?? null,
    input: jobSpec.input, output: jobSpec.output, classpath: "", files,
  }
}

module.exports = { weaveProject }
