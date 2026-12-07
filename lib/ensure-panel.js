/**
 * 技能库插件（local-skill-panel）的自愈挂载。
 *
 * 安装器已经把面板插件写到 `$DSH_HOME/dsh-go/plugins/local-skill-panel` 并尝试登记进
 * web profile；但首次安装可能发生在这种顺序：先跑 install.sh、App 还没建 profiles/web，
 * 或者 `dsh plugin add` 在离线机上失败。这里在引擎启动时补登记，保证「重启一次就生效」。
 *
 * 只补缺、不改已有条目；任何异常都吞掉，绝不因为一个界面插件影响引擎启动。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PKG = 'local-skill-panel'
const REL_LINK = `../../dsh-go/plugins/${PKG}`

function homeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/**
 * @returns {{ok: boolean, changed?: boolean, reason?: string}}
 *   changed=true 表示刚写进 profile，需要重启引擎才会加载。
 */
export function ensureSkillPanel() {
  const home = homeDir()
  const src = path.join(home, 'dsh-go', 'plugins', PKG)
  if (!fs.existsSync(path.join(src, 'package.json'))) return { ok: false, reason: 'panel-not-installed' }

  const profile = path.join(home, 'profiles', 'web')
  const pkgFile = path.join(profile, 'package.json')
  if (!fs.existsSync(pkgFile)) return { ok: false, reason: 'no-profile-yet' }

  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
  } catch {
    return { ok: false, reason: 'bad-profile-json' }
  }
  if (pkg === null || typeof pkg !== 'object') return { ok: false, reason: 'bad-profile-json' }

  let changed = false
  if (pkg.dependencies === null || typeof pkg.dependencies !== 'object') pkg.dependencies = {}
  if (pkg.dependencies[PKG] === void 0) {
    pkg.dependencies[PKG] = `link:${REL_LINK}`
    changed = true
  }

  const dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {}
  const profileCfg = dsh.profile && typeof dsh.profile === 'object' ? dsh.profile : {}
  const bundles = Array.isArray(profileCfg.bundles) ? profileCfg.bundles.slice() : []
  if (!bundles.includes(PKG)) {
    bundles.push(PKG)
    profileCfg.bundles = bundles
    dsh.profile = profileCfg
    pkg.dsh = dsh
    changed = true
  }

  if (changed) {
    try {
      fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`)
    } catch {
      return { ok: false, reason: 'profile-readonly' }
    }
  }

  // profile 侧的实体链接（dsh 只认 node_modules 下真实存在的目录，或由 pnpm 建立的链接）
  try {
    const modules = path.join(profile, 'node_modules')
    fs.mkdirSync(modules, { recursive: true })
    const link = path.join(modules, PKG)
    if (!fs.existsSync(link)) fs.symlinkSync(REL_LINK, link, 'dir')
  } catch {
    /* 没有写权限就交给 dsh plugin add */
  }

  return { ok: true, changed }
}
