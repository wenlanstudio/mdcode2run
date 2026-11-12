"use strict"
/**
 * build——javac 编译 + jar 打包（MR-EXECUTOR §3 build.js）。
 *
 * 职责边界：只管「源文件集 → 可运行 jar」这一步，环境解析（JDK/classpath）归 env.js、
 * 编排归 index.js。javac 的两个保真点：-J-Duser.language=en（诊断钉死英文——系统中文
 * locale 的 GBK 输出会打碎 remap 的行匹配，诊断是机器要读的，稳定性优先于本地化）、
 * -encoding UTF-8。jar 用 cfe 带主类（RunJar 只认 manifest 的绕法）。
 */
const { runProc } = require("./workdir")

const compile = async (jdk, cp, classes, srcs, { onChunk } = {}) =>
  runProc(jdk.javac, ["-J-Duser.language=en", "-encoding", "UTF-8", "-cp", cp, "-d", classes, ...srcs], {
    timeoutMs: 60000, onChunk,
  })

const pack = async (jdk, jarPath, mainClass, classes) =>
  runProc(jdk.jar, ["cfe", jarPath, mainClass, "-C", classes, "."], { timeoutMs: 60000 })

module.exports = { compile, pack }
