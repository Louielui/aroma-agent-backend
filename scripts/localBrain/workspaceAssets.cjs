'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { directory } = require('../../src/localBrain/next/experimentControl')
const baseline = require('./ownerWorkspaceAssets.json')

const changed = Object.freeze(['guest/answerPreview.cjs', 'guest/main.cjs', 'guest/protocol.cjs', 'inference.cjs'])
const overrides = path.join(__dirname, 'workspaceAssetChanges')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function checkedAssets(root, manifest) {
  directory(root)
  function inventory(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const file = path.join(dir, entry.name)
      const stat = fs.lstatSync(file)
      if (entry.isSymbolicLink() || fs.realpathSync(file).toLowerCase() !== file.toLowerCase()) throw Error('workspace_asset_redirected')
      if (stat.isDirectory()) return inventory(file)
      if (!stat.isFile() || stat.nlink !== 1) throw Error('workspace_asset_redirected')
      return [path.relative(root, file).replaceAll('\\', '/')]
    })
  }
  const found = inventory(path.resolve(root)).sort()
  if (JSON.stringify(found) !== JSON.stringify(manifest.map(entry => entry.path))) throw Error('workspace_asset_inventory_changed')
  for (const entry of manifest) {
    const bytes = fs.readFileSync(path.join(root, entry.path))
    if (entry.bytes !== bytes.length || entry.sha256 !== sha(bytes)) throw Error('workspace_asset_hash_changed')
  }
}

function replacementBytes(name) {
  return fs.readFileSync(path.join(overrides, name), 'utf8').replace(/\r\n/g, '\n')
}

function assetManifest() {
  const rows = new Map(baseline.map(row => [row.path, row]))
  for (const name of changed) {
    const bytes = replacementBytes(name)
    rows.set(name, { path: name, bytes: Buffer.byteLength(bytes), sha256: sha(bytes) })
  }
  return [...rows.keys()].sort().map(name => rows.get(name))
}

function stageAssets(source, target) {
  if (!path.isAbsolute(source) || !path.isAbsolute(target)) throw Error('workspace_asset_absolute_paths_required')
  checkedAssets(source, baseline)
  directory(path.dirname(target))
  fs.mkdirSync(target)
  const rows = assetManifest()
  for (const { path: name } of rows) {
    const dest = path.join(target, name)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    if (changed.includes(name)) fs.writeFileSync(dest, replacementBytes(name), { flag: 'wx' })
    else fs.copyFileSync(path.join(source, name), dest, fs.constants.COPYFILE_EXCL)
  }
  checkedAssets(target, rows)
  return rows
}

if (require.main === module) {
  const args = process.argv.slice(2)
  if (args.length !== 2) throw Error('workspace_asset_stage_requires_source_and_new_target')
  const rows = stageAssets(...args)
  console.log(JSON.stringify({ files: rows.length, manifestSha256: sha(JSON.stringify(rows)) }))
}

module.exports = { assetManifest, checkedAssets, stageAssets }
