/**
 * data：读取游戏数据文件（GameFS 的 data/ 目录）。
 * 记录“哪个单元读过哪个文件”，数据文件变化时开发工具据此重载相关单元。
 *
 * 套件资源（004 第 19.3 节 A）：路径写成 @pot/kit/<名字>/<路径> 时，先读游戏的 data/kits/<名字>/<路径>
 * （pot build 或 pot eject 复制的副本），没有再读宿主的套件目录（host.readKit）。
 * 读者同时登记在 @pot/kit/<名字>/<路径> 与 kits/<名字>/<路径> 两个键下，套件目录与游戏副本的变化都能找到读者。
 */
import { Context, Service } from 'cordis'
import type { Host } from './host'
import { unitOf } from './units'

declare module 'cordis' {
  interface Context {
    data: DataService
  }
}

export const KIT_PREFIX = '@pot/kit/'
const KIT_PATH = /^([a-z][a-z0-9-]*)\/(.+)$/

function stripBom(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item)
    return Object.freeze(value)
  }
  const proto = Object.getPrototypeOf(value)
  if (proto === Object.prototype || proto === null) {
    for (const key of Object.keys(value)) deepFreeze((value as any)[key])
    return Object.freeze(value)
  }
  return value
}

function deepClone<T>(value: T): T {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(deepClone) as any
  const proto = Object.getPrototypeOf(value)
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, any> = {}
    for (const key of Object.keys(value)) out[key] = deepClone((value as any)[key])
    return out as T
  }
  return value
}

export interface DataLoadOptions {
  /** 为真时返回可修改的深拷贝副本；缺省返回缓存的只读冻结对象 */
  mutable?: boolean
}

export class DataService extends Service {
  /** path → 读取过它的单元 */
  private _readers = new Map<string, Set<string>>()
  /** path → 源文本与已解析并递归冻结的 JSON 对象 */
  private _cache = new Map<string, { raw: string; value: any }>()

  constructor(ctx: Context, private _host: Host) {
    super(ctx, 'data')
  }

  private _track(path: string) {
    const unit = unitOf(this.ctx)
    if (!unit) return
    for (const key of path.startsWith(KIT_PREFIX) ? [path, `kits/${path.slice(KIT_PREFIX.length)}`] : [path]) {
      let set = this._readers.get(key)
      if (!set) this._readers.set(key, set = new Set())
      set.add(unit)
    }
  }

  private _read(path: string): string | null {
    if (!path.startsWith(KIT_PREFIX)) return stripBom(this._host.readText(`data/${path}`))
    const rest = path.slice(KIT_PREFIX.length)
    if (!KIT_PATH.test(rest) || rest.split('/').includes('..')) throw new Error(`套件资源路径不对："${path}"，应为 @pot/kit/<名字>/<路径>`)
    const local = stripBom(this._host.readText(`data/kits/${rest}`))
    if (local !== null) return local
    return stripBom(this._host.readKit?.(rest))
  }

  /** 读取文本；不存在时抛错 */
  text(path: string): string {
    path = normalize(path)
    this._track(path)
    const text = this._read(path)
    if (text === null || text === undefined) throw new Error(`数据文件不存在：${display(path)}`)
    return text
  }

  /** 读取 JSON：缺省返回缓存的只读冻结对象（界面每帧调用无重复解析开销）；需原地修改时传 { mutable: true } */
  load<T = any>(path: string, options?: DataLoadOptions): T {
    const norm = normalize(path)
    this._track(norm)
    const raw = this._read(norm)
    if (raw === null || raw === undefined) {
      this._cache.delete(norm)
      throw new Error(`数据文件不存在：${display(norm)}`)
    }
    let entry = this._cache.get(norm)
    if (!entry || entry.raw !== raw) {
      let parsed: any
      try {
        parsed = JSON.parse(raw)
      } catch (error: any) {
        throw new Error(`数据文件 ${display(norm)} 不是合法 JSON：${error?.message ?? error}`)
      }
      entry = { raw, value: deepFreeze(parsed) }
      this._cache.set(norm, entry)
    }
    return options?.mutable ? deepClone(entry.value) : entry.value
  }

  /** 清除指定数据文件（省略时为全部）的 JSON 解析缓存；套件资源与 data/kits/ 副本同步失效 */
  invalidate(path?: string) {
    if (path === undefined) {
      this._cache.clear()
      return
    }
    const norm = normalize(path)
    this._cache.delete(norm)
    if (norm.startsWith(KIT_PREFIX)) this._cache.delete(`kits/${norm.slice(KIT_PREFIX.length)}`)
    else if (norm.startsWith('kits/')) this._cache.delete(`${KIT_PREFIX}${norm.slice('kits/'.length)}`)
  }

  exists(path: string) {
    path = normalize(path)
    this._track(path)
    const text = this._read(path)
    return text !== null && text !== undefined
  }

  /** 读取过某个数据文件的单元；path 可以是 data/ 下的路径，也可以是 @pot/kit/<名字>/<路径> */
  readers(path: string): string[] {
    return [...this._readers.get(normalize(path)) ?? []]
  }

  dependencies() {
    const result: Record<string, string[]> = {}
    for (const [path, set] of this._readers) result[path] = [...set]
    return result
  }
}

function normalize(path: string) {
  path = path.replace(/\\/g, '/')
  if (path.startsWith(KIT_PREFIX)) return path
  return path.replace(/^\/+/, '').replace(/^data\//, '')
}

function display(path: string) {
  return path.startsWith(KIT_PREFIX) ? path : `data/${path}`
}
