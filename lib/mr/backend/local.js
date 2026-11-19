"use strict"
/**
 * backend/local——本地提交后端（MR-EXECUTOR §3 backend/local.js）。
 *
 * 职责边界：清输出目录 + spawn 主类。本地后端 = IDEA 式直接启动主类（绕开 hadoop.cmd：
 * 发行版脚本对带空格的 JDK 路径有多处裸展开；且 hadoop jar 外壳对本机调试没有增益）。
 * classpath = conf（hermetic core-site）+ classes + 发行版 jar 全集。集群后端（yarn）
 * 是 M6 的事，spawn 点已收拢在此。
 */
const fs = require("fs")
const path = require("path")
const { WIN, CP_SEP } = require("../env")
const { rmRf, runProc } = require("../workdir")
const { listOutputFiles } = require("../observe")

/**
 * 本地提交。成功与否看退出码；stdout/stderr 原样回传（RunReport.job 观测字段）。
 * @returns {{code, stdout, stderr, outDir, durationMs}}
 */
const submit = async (woven, { workdir, jdk, hadoopHome, cp, timeoutMs, onChunk, onStage }) => {
  const started = Date.now()
  // MR 规矩：输出目录必须不存在。引擎代劳清除并提示（作业可重复提交）。
  const outDir = path.join(workdir, woven.output)
  if (fs.existsSync(outDir)) {
    rmRf(outDir)
    onStage?.("clean", { path: outDir })
  }

  // 原生层锚点恒等于 Hadoop 发行版自己的 bin——winutils.exe / hadoop.dll 由用户
  // 合并进这个目录（单目录模型），不再有独立 winutilsHome 候选链。
  const nativeBin = path.join(hadoopHome, "bin")
  const env = {
    ...process.env,
    HADOOP_HOME: hadoopHome,                 // winutils / hadoop.dll 的查找锚点
    JAVA_HOME: jdk.home.replace(/[\\/]bin$/, ""),
  }
  env.PATH = `${nativeBin}${path.delimiter}${path.join(jdk.bin)}${path.delimiter}${env.PATH ?? ""}`
  const classes = path.join(workdir, "classes")
  // java.library.path 指向原生 bin——hadoop.dll 在那里（原生 chmod/mkdir 走它）；
  // 绕过 hadoop.cmd 时得自己给。路径一律正斜杠（Hadoop Path 对反斜杠不友好）。
  const s = await runProc(path.join(jdk.bin, WIN ? "java.exe" : "java"),
    [WIN ? `-Djava.library.path=${nativeBin}` : "-Djava.library.path=...",
      "-cp", [path.join(workdir, "conf"), classes, cp].join(CP_SEP), woven.mainClass,
      path.join(workdir, woven.input).split(path.sep).join("/"),
      outDir.split(path.sep).join("/")],
    { cwd: workdir, env, timeoutMs: timeoutMs ?? 180000, onChunk })
  const { files, bytes } = listOutputFiles(outDir)
  return { code: s.code, stdout: s.stdout, stderr: s.stderr, outDir, outputFiles: files, bytes, durationMs: Date.now() - started }
}

module.exports = { submit }
