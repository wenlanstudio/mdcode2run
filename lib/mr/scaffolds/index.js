"use strict"
/**
 * scaffolds 分派（MR-EXECUTOR §1 两轴正交的 A 轴）：按 scaffold 选适配器。
 * 新增一档 = 加一个模块 + 在此注册一行，不碰其它模块。
 */
const { weaveBody } = require("./body")
const { weaveMethod } = require("./method")
const { weaveClass } = require("./class")
const { weaveProject } = require("./project")

const SCAFFOLDS = { body: weaveBody, method: weaveMethod, class: weaveClass, project: weaveProject }

const scaffoldOf = name => SCAFFOLDS[name] ?? null

module.exports = { scaffoldOf }
