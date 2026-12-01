"use strict"
/**
 * runners/remote-file.js —— file= 块的远程物化（2026-12-01）。
 *
 * 与本地 file= 共用角色与结果契约，只换落盘位置：块体经 SFTP 写到目标节点的
 * 绝对路径。写临时文件再 rename，避免中断留下半截文件；写完回传 sha256 与字节数，
 * 宿主可直接显示「已物化 user@host:/path（sha256: …）」。
 *
 * 复用 ssh-conn.js 的 connectRemote——免密（agent/私钥）优先、密码回退，
 * 与远端 shell / hive-ssh 同一套认证语义。引擎已有 ssh2 正式依赖，不引入新包。
 */

const crypto = require("crypto")
const path = require("path")
const { connectRemote, loadSsh2 } = require("./ssh-conn")
const { parseFrontMatter } = require("./shell")

const DEFAULT_CONNECT_TIMEOUT = 15000

/**
 * 从 meta.remote + 引擎配置 + front-matter 解析目标；不把密码写进任何返回值。
 * @param md 原始 md 文本——front-matter 里的 host/user/凭据从这里解析；
 *           fm 视图（{codeExec, top}）没有原始文本，绝不能用 fm.md（恒 undefined）。
 */
const resolveRemoteTarget = (meta, config = {}, fm = {}, md = "") => {
  const spec = meta?.remote
  if (!spec?.host || !spec?.path) throw new Error("远程 file= 缺 host 或路径")
  if (!path.posix.isAbsolute(spec.path)) throw new Error(`远程 file= 路径须为绝对路径：${spec.path}`)

  const parsed = parseFrontMatter(String(md ?? fm?.md ?? ""))
  const host = spec.host || String(config.HOST ?? "").trim() || parsed.host
  const user = spec.user || String(config.USER ?? "").trim() || parsed.user
    || [...parsed.credentials.keys()][0] || ""
  if (!host) throw new Error("远程 file= 缺主机：写 @host:/abs/path 或配置 shell.HOST")
  if (!user) throw new Error("远程 file= 缺用户名：写 @user@host:/abs/path 或配置 shell.USER")

  const allowed = config.REMOTE_ALLOW_PATHS ?? config.ALLOW_REMOTE_PATHS
  if (allowed) {
    const list = (Array.isArray(allowed) ? allowed : String(allowed).split(/[,;]/))
      .map(s => String(s).trim()).filter(Boolean)
    const hit = list.some(p => {
      const base = p.endsWith("/") ? p.slice(0, -1) : p
      return spec.path === base || spec.path.startsWith(base + "/")
    })
    if (!hit) throw new Error(`远程 file= 路径不在白名单：${spec.path}（shell.REMOTE_ALLOW_PATHS）`)
  }

  const password = parsed.credentials.get(user)
    || parsed.credentials.get(String(user).toLowerCase())
    || String(config.PASSWORD ?? "").trim() || ""
  return {
    mode: "remote",
    host,
    user,
    port: Number(config.PORT ?? 22) || 22,
    password,
  }
}

const sftpCall = (sftp, method, args = []) => new Promise((resolve, reject) => {
  sftp[method](...args, (err, value) => (err ? reject(err) : resolve(value)))
})

/** SFTP 版 mkdir -p；路径一律 POSIX 绝对路径。 */
const mkdirP = async (sftp, dir) => {
  const parts = String(dir).split("/").filter(Boolean)
  let cur = ""
  for (const part of parts) {
    cur += "/" + part
    try {
      await sftpCall(sftp, "stat", [cur])
    } catch (error) {
      if (error?.code === 4) continue   // EEXIST：并发创建，视作已存在
      await sftpCall(sftp, "mkdir", [cur])
    }
  }
}

/**
 * 物化一个 file= 块到远程节点。
 * @param {{meta: object, code: string}} fence
 * @param {object} config 引擎层 shell 配置（HOST/USER/PORT/PASSWORD/REMOTE_ALLOW_PATHS）
 * @param {object} fm 文档 front-matter 视图（frontMatterOf 的返回）
 * @param {string} md 原始 md 文本——用于解析 front-matter 里的 host/user/凭据
 * @returns {{target: string, sha256: string, size: number}}
 */
const writeRemoteFileFence = async (fence, config = {}, fm = {}, md = "") => {
  const meta = fence?.meta
  const spec = meta?.remote
  if (!spec) throw new Error("writeRemoteFileFence 只接受 fileScope=remote 的块")
  const target = resolveRemoteTarget(meta, config, fm, md)
  const ssh2 = loadSsh2()
  if (!ssh2) throw new Error("SSH 库未安装：请在 mdcode2run 目录下执行 `npm install ssh2`")

  const timeout = Number(config.CONNECT_TIMEOUT ?? DEFAULT_CONNECT_TIMEOUT) || DEFAULT_CONNECT_TIMEOUT
  const conn = await connectRemote(ssh2, target, timeout)
  let sftp = null
  let tmp = null
  try {
    sftp = await sftpCall(conn, "sftp", [])
    const dir = path.posix.dirname(spec.path)
    if (dir !== "/") await mkdirP(sftp, dir)

    const body = String(fence.code ?? "")
    const text = body.endsWith("\n") ? body : body + "\n"
    const bytes = Buffer.from(text, "utf8")
    tmp = `${spec.path}.mdcode2run-${process.pid}-${Date.now()}.tmp`
    await sftpCall(sftp, "writeFile", [tmp, bytes])
    // OpenSSH 的 SFTP rename 覆盖已存在目标会返回 SSH_FX_FAILURE(code 4)——
    // "Failure" 这个裸错误就是它。先 unlink 再 rename，恢复「原子替换」语义。
    try {
      await sftpCall(sftp, "stat", [spec.path])
      await sftpCall(sftp, "unlink", [spec.path])
    } catch (error) {
      if (error?.code !== 2) throw error   // 2 = SSH_FX_NO_SUCH_FILE，目标不存在，正常
    }
    await sftpCall(sftp, "rename", [tmp, spec.path])
    tmp = null

    const st = await sftpCall(sftp, "stat", [spec.path])
    if (Number(st?.size) !== bytes.length) {
      throw new Error(`远程文件校验失败：${spec.path} 大小 ${st?.size} != ${bytes.length}`)
    }
    return {
      target: `${target.user}@${target.host}:${spec.path}`,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    }
  } catch (error) {
    if (sftp && tmp) { try { await sftpCall(sftp, "unlink", [tmp]) } catch { /* best effort */ } }
    throw error
  } finally {
    try { conn.end() } catch { /* gone */ }
  }
}

module.exports = { resolveRemoteTarget, mkdirP, writeRemoteFileFence }
