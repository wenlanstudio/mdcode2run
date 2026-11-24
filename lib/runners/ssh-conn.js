/**
 * runners/ssh-conn.js —— ssh2 连接管理（从 runners/shell.js 原样抽出，2026-11-24 会话化时共享）。
 *
 * 一次性执行（runners/shell.js）与持久会话（runners/shell-session.js）共用同一套
 * 建连逻辑：免密（agent/私钥）优先、密码（含 keyboard-interactive）回退。会话侧把
 * connectRemote 返回的 conn 长期持有，不再「跑完即断」；本模块只负责把连接建起来。
 *
 * ssh2 是纯 JS（不是原生模块），作为正式 npm 依赖随包分发——不再外挂 shell_exec_lib 目录。
 */

const fs = require("fs")
const os = require("os")
const path = require("path")

const loadSsh2 = () => {
  try { return require("ssh2") }
  catch (error) {
    console.warn("[ssh-conn] ssh2 unavailable:", error?.message ?? error)
    return null
  }
}

/** ~/.ssh 里第一把默认私钥。 */
const defaultPrivateKey = () => {
  for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
    const file = path.join(os.homedir(), ".ssh", name)
    try { if (fs.existsSync(file)) return fs.readFileSync(file) }
    catch { /* unreadable → next candidate */ }
  }
  return null
}

/**
 * ssh2 的 `agent` 只接受 socket/管道路径或 'pageant'（没有 true 自动探测）。
 * Windows：只认 OpenSSH agent 的命名管道——旧版在管道缺席时盲回退 'pageant'，
 * 而 Pageant 不在时 ssh2 的 agent 认证错误会中断整条认证链，连本可成功的
 * 私钥也连坐失败（2026-11-24 会话化真机踩到）。其他平台：SSH_AUTH_SOCK。
 */
const agentPath = () => {
  if (process.platform === "win32") {
    const pipe = "\\\\.\\pipe\\openssh-ssh-agent"
    try { if (fs.existsSync(pipe)) return pipe } catch { /* pipe stat failed */ }
    return ""
  }
  return process.env.SSH_AUTH_SOCK || ""
}

const connectOnce = (ssh2, target, authCfg, timeout) => new Promise((resolve, reject) => {
  const { Client } = ssh2
  const conn = new Client()
  // 'keyboard-interactive' 只是把 prompt 转成事件发出来，必须自己接管应答
  // （用同一个密码回答所有 prompt），否则认证挂起到超时
  if (authCfg.password) {
    conn.on("keyboard-interactive", (name, instructions, lang, prompts, finish) => {
      finish((prompts ?? []).map(() => authCfg.password))
    })
  }
  const cleanup = (keepErrorSink = false) => {
    clearTimeout(timer)
    conn.removeListener("ready", onReady)
    conn.removeListener("error", onError)
    // ssh2 在 end()/超时后仍可能延迟 emit 'error'（client-timeout、socket hang up）。
    // 若此时已移除全部监听器，EventEmitter 会把它升级成未捕获异常，
    // 穿过宿主 IPC 变成「意外的主进程错误」。留一个常驻 no-op 兜底。
    if (keepErrorSink) conn.on("error", () => {})
  }
  const timer = setTimeout(() => {
    cleanup(true)
    conn.end()
    reject(new Error(`连接 ${target.user}@${target.host}:${target.port} 超时（>${Math.round(timeout / 1000)}s）`))
  }, timeout)
  // 成功路径同样留常驻 error sink：resolve 到调用方挂上自己的 error 监听之间有窗口，
  // 延迟 emit 的 error（路由抖动、服务端踢连接）没人接就是 uncaughtException
  const onReady = () => { cleanup(true); resolve(conn) }
  const onError = err => { cleanup(); try { conn.end() } catch { /* not connected */ } reject(err) }
  conn.on("ready", onReady).on("error", onError)
  conn.connect({ host: target.host, port: target.port, username: target.user, readyTimeout: timeout, ...authCfg })
})

/** 免密优先（agent/私钥），失败再回退密码。 */
const connectRemote = async (ssh2, target, timeout) => {
  const attempts = []
  const agent = agentPath()
  const key = defaultPrivateKey()
  if (agent || key) {
    attempts.push({
      label: "免密登录（agent/私钥）",
      cfg: {
        ...(agent ? { agent } : {}),
        ...(key ? { privateKey: key } : {}),
        authHandler: [...(agent ? ["agent"] : []), "publickey"],
      },
    })
  }
  if (target.password) {
    attempts.push({
      label: `密码登录（${target.user}）`,
      cfg: { password: target.password, tryKeyboard: true, authHandler: ["password", "keyboard-interactive"] },
    })
  }
  if (!attempts.length) {
    throw new Error("既没有可用的免密凭据（agent/私钥），也没有可用的密码（frontmatter 或引擎配置 shell.PASSWORD），无法连接")
  }
  const errors = []
  for (const { label, cfg } of attempts) {
    try {
      const conn = await connectOnce(ssh2, target, cfg, timeout)
      conn.authLabel = label
      return conn
    } catch (error) {
      errors.push(`${label} → ${error?.message ?? error}`)
    }
  }
  const hint = target.password ? "" : "\n（未配置该用户的密码，只试了免密）"
  throw new Error(`SSH 连接失败：\n${errors.join("\n")}${hint}`)
}

module.exports = { loadSsh2, defaultPrivateKey, agentPath, connectOnce, connectRemote }
