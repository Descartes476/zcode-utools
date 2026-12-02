/**
 * make-logo.mjs — 零依赖生成 logo.png（256×256 RGBA，zlib 手工 PNG 编码）。
 * 设计：深色圆角底 + 品牌蓝粗勾（todo）+ 右下小仪表弧（quota），双色代表两个功能。
 */
import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

const SIZE = 256

// 画布 RGBA
const px = new Uint8Array(SIZE * SIZE * 4)
const setPixel = (x, y, r, g, b, a = 255) => {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return
  const offset = (y * SIZE + x) * 4
  // 简单 alpha 混合
  const srcA = a / 255
  px[offset] = Math.round(r * srcA + px[offset] * (1 - srcA))
  px[offset + 1] = Math.round(g * srcA + px[offset + 1] * (1 - srcA))
  px[offset + 2] = Math.round(b * srcA + px[offset + 2] * (1 - srcA))
  px[offset + 3] = 255
}

const BG = [22, 24, 29] // #16181d
const BLUE = [59, 130, 246] // #3b82f6
const PURPLE = [139, 92, 246] // #8b5cf6
const WHITE = [232, 234, 237]

// 圆角矩形底（半径 52）
const RADIUS = 52
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    // 到圆角矩形内部的距离：取四角圆心距离判断
    const cx = Math.min(Math.max(x, RADIUS), SIZE - RADIUS)
    const cy = Math.min(Math.max(y, RADIUS), SIZE - RADIUS)
    const dist = Math.hypot(x - cx, y - cy)
    if (dist <= RADIUS) {
      const edge = Math.min(Math.max(RADIUS - dist, 0), 1.5) // 1.5px 抗锯齿边
      setPixel(x, y, BG[0], BG[1], BG[2], 255 * (edge / 1.5 || 1))
    }
  }
}

// 粗线段（带端点圆头）
function thickLine(x1, y1, x2, y2, width, color) {
  const length = Math.hypot(x2 - x1, y2 - y1)
  const steps = Math.ceil(length * 2)
  for (let index = 0; index <= steps; index++) {
    const t = index / steps
    const cx = x1 + (x2 - x1) * t
    const cy = y1 + (y2 - y1) * t
    const w = width / 2
    for (let dy = -Math.ceil(w); dy <= Math.ceil(w); dy++) {
      for (let dx = -Math.ceil(w); dx <= Math.ceil(w); dx++) {
        const d = Math.hypot(dx, dy)
        if (d <= w) {
          const soft = Math.min(Math.max(w - d, 0), 1.2)
          setPixel(Math.round(cx + dx), Math.round(cy + dy), color[0], color[1], color[2], 255 * (soft / 1.2 || 1))
        }
      }
    }
  }
}

// 大勾（todo）：左中到中下到右上
thickLine(58, 132, 108, 182, 26, BLUE)
thickLine(108, 182, 196, 94, 26, BLUE)

// 右下仪表弧（quota）：以 (176, 176) 为圆心画 210°..300° 的弧
{
  const cx = 176
  const cy = 176
  const radiusOuter = 44
  const radiusInner = 28
  for (let angle = 200; angle <= 320; angle += 0.5) {
    const rad = (angle * Math.PI) / 180
    for (let r = radiusInner; r <= radiusOuter; r += 0.5) {
      const soft = Math.min(Math.max(radiusOuter - r, 0), 1.2)
      setPixel(Math.round(cx + r * Math.cos(rad)), Math.round(cy + r * Math.sin(rad)), PURPLE[0], PURPLE[1], PURPLE[2], 255 * (soft / 1.2 || 1))
    }
  }
  // 仪表指针
  thickLine(176, 176, 176 + 30 * Math.cos((250 * Math.PI) / 180), 176 + 30 * Math.sin((250 * Math.PI) / 180), 10, WHITE)
}

// ---- PNG 编码 ----
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])))
  return Buffer.concat([length, typeBuf, data, crc])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // RGBA
// 每行前置 filter byte 0
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0
  Buffer.from(px.buffer, y * SIZE * 4, SIZE * 4).copy(raw, y * (SIZE * 4 + 1) + 1)
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])

writeFileSync(new URL('../logo.png', import.meta.url), png)
console.log(`logo.png written: ${png.length} bytes`)
