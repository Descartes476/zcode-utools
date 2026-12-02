/**
 * pack-upx.cjs — 零依赖打包真正的 uTools .upx 插件包（gzip 压缩的 Electron ASAR 归档）。
 *
 * 用法：
 *   ELECTRON_RUN_AS_NODE=1 "%LOCALAPPDATA%\Programs\utools\uTools.exe" tools/pack-upx.cjs
 *
 * 输出：ZCodeHelper-<version>.upx（根目录）
 */
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const ROOT = path.resolve(__dirname, '..')
const INCLUDE = ['plugin.json', 'logo.png', 'preload.js', 'public', 'lib', 'adapters']

function buildAsar(rootDir, entries) {
  const chunks = []
  let offset = 0

  function addEntry(fullPath) {
    const stat = fs.statSync(fullPath)
    if (stat.isDirectory()) {
      const files = {}
      const names = fs.readdirSync(fullPath).sort()
      for (const name of names) {
        files[name] = addEntry(path.join(fullPath, name))
      }
      return { files }
    }
    const buf = fs.readFileSync(fullPath)
    const meta = { size: buf.length, offset: String(offset) }
    chunks.push(buf)
    offset += buf.length
    return meta
  }

  const rootFiles = {}
  for (const name of entries) {
    const full = path.join(rootDir, name)
    if (!fs.existsSync(full)) throw new Error(`缺少必需文件/目录：${name}`)
    rootFiles[name] = addEntry(full)
  }

  const headerJson = Buffer.from(JSON.stringify({ files: rootFiles }), 'utf8')
  const alignedJsonLen = (headerJson.length + 3) & ~3
  const headerPicklePayloadSize = 4 + alignedJsonLen
  const headerPickleSize = 4 + headerPicklePayloadSize

  const header = Buffer.alloc(8 + headerPickleSize)
  header.writeUInt32LE(4, 0) // outer size pickle payload length
  header.writeUInt32LE(headerPickleSize, 4) // inner header pickle byte length
  header.writeUInt32LE(headerPicklePayloadSize, 8) // inner header pickle payload length
  header.writeUInt32LE(headerJson.length, 12) // JSON string byte length
  headerJson.copy(header, 16)

  return Buffer.concat([header, ...chunks])
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'))
const outName = `ZCodeHelper-${manifest.version}.upx`
const outPath = path.join(ROOT, outName)

const asarBuf = buildAsar(ROOT, INCLUDE)
const upxBuf = zlib.gzipSync(asarBuf, { level: 9 })
fs.writeFileSync(outPath, upxBuf)

console.log(`PACK OK: ${outName} (asar ${asarBuf.length} bytes -> upx ${upxBuf.length} bytes)`)
