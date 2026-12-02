const chatgpt = require('./chatgpt.js')
const deepseek = require('./deepseek.js')
const deepseekAccount = require('./deepseek-account.js')
const litellm = require('./litellm.js')
const openai = require('./openai.js')
const zaiCoding = require('./zai-coding.js')
/** 适配器注册表：新增 provider 只要在这里挂一行。 */
const ADAPTERS = new Map([
  [chatgpt.type, chatgpt],
  [deepseek.type, deepseek],
  [deepseekAccount.type, deepseekAccount],
  [litellm.type, litellm],
  [openai.type, openai],
  [zaiCoding.type, zaiCoding],
])

function getAdapter(type) {
  return ADAPTERS.get(String(type ?? ''))
}

function adapterTypes() {
  return [...ADAPTERS.keys()]
}

module.exports = {
  ADAPTERS,
  getAdapter,
  adapterTypes,
}
