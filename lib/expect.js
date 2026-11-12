/**
 * expect= 断言的核对——执行后检查（DESIGN §5.1 / FENCE §4），纯函数零状态。
 *
 * 三形态一个键：
 *   expect=<串>           输出面（stdout 与 text 合并）包含 <串>
 *   expect=@<相对路径>     章工作目录内文件存在且非空
 *   expect=@<相对路径>:<串> 文件存在且内容包含 <串>
 *
 * 检查对象是「输出面」而非单独 stdout：eval 族解释器的尾表达式回显落在 result.text
 * （python-session 即如此），只查 stdout 会让官方示例 `1 + 2 + 3` expect=6 必挂。
 * @ 路径一律按章工作目录解析——shell 一次性块的 cwd 是文档目录，不是章工作目录。
 */
const fs = require("fs")
const path = require("path")

/** 输出归一：换行统一 + trim。CRLF / 尾空行不参与「包含」判定。 */
const normalize = text => String(text ?? "").replace(/\r\n/g, "\n").trim()

/**
 * @param {string} spec expect= 原始值（解析层已校验：空值/非法 @ 路径到不了这）
 * @param {{ok: boolean, stdout?: string, text?: string}} result 契约结果（约定 ok 为真才调用）
 * @param {string} workdir 章工作目录绝对路径（@ 形态的解析基准）
 * @returns {null | {target: "stdout"|"file", expected: string, actual: string}}
 *   通过返回 null；失败返回进契约 expect 字段（DESIGN §9）
 */
const checkExpect = (spec, result, workdir) => {
  const value = String(spec ?? "")
  if (!value.startsWith("@")) {
    const output = normalize(`${result.stdout ?? ""}\n${result.text ?? ""}`)
    if (output.includes(value)) return null
    return { target: "stdout", expected: value, actual: output }
  }
  const rest = value.slice(1)
  const at = rest.indexOf(":")          // 相对路径不含冒号，取第一个 ":" 分路径与串
  const rel = at < 0 ? rest : rest.slice(0, at)
  const wanted = at < 0 ? undefined : rest.slice(at + 1)
  const fail = checkFile(workdir, rel, wanted)
  return fail ? { target: "file", expected: value, actual: fail } : null
}

/** @ 形态核对：返回 null 通过，否则人话失败描述。 */
const checkFile = (workdir, rel, wanted) => {
  const full = path.join(workdir, rel)
  let stat
  try { stat = fs.statSync(full) } catch { return `文件 ${rel} 不存在` }
  if (!stat.isFile()) return `文件 ${rel} 不是普通文件`
  if (wanted === undefined) return stat.size > 0 ? null : `文件 ${rel} 为空`
  let content
  try { content = normalize(fs.readFileSync(full, "utf8")) } catch { return `文件 ${rel} 读取失败` }
  return content.includes(wanted) ? null : `文件 ${rel} 内容不含 "${wanted}"`
}

/** 断言失败的人话错误串（result.error 用；CLI 非 json 模式只显示 error）。 */
const expectError = fail =>
  fail.target === "stdout"
    ? `断言未通过：输出应包含 "${fail.expected}"，实际输出：\n${fail.actual}`
    : `断言未通过：${fail.actual}（expect=${fail.expected}）`

module.exports = { checkExpect, expectError }
