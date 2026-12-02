import * as chatgpt from './chatgpt.mjs'
import * as deepseek from './deepseek.mjs'
import * as deepseekAccount from './deepseek-account.mjs'
import * as litellm from './litellm.mjs'
import * as openai from './openai.mjs'
import * as zaiCoding from './zai-coding.mjs'

/** 适配器注册表：新增 provider 只要在这里挂一行。 */
export const ADAPTERS = new Map([
  [chatgpt.type, chatgpt],
  [deepseek.type, deepseek],
  [deepseekAccount.type, deepseekAccount],
  [litellm.type, litellm],
  [openai.type, openai],
  [zaiCoding.type, zaiCoding],
])

export function getAdapter(type) {
  return ADAPTERS.get(String(type ?? ''))
}

export function adapterTypes() {
  return [...ADAPTERS.keys()]
}
