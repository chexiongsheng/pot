/**
 * GLSL ES 300/310 AST → WGSL 1.0 类型推导、std140 布局反射与代码生成器（009 第 3.2 节）。
 * 特性覆盖：
 * - 散装顶层 uniform 按 WGSL/std140 对齐收拢至 @group(0) @binding(0) PotUniforms（仅打入从 main 可达的活动项）
 * - sampler2D / samplerCube 拆分为 @group(1) 成对的 texture_* 与 sampler（pot_ShadowMap 映射为 texture_depth_2d）
 * - 支持函数重载名字消歧、sampler* 形参展开、out/inout 形参指针临时变量提升、可变形参拷贝
 * - 支持延迟 discard（消除 Three.js alphatest_fragment 等早退导致的后续 dpdx/textureSample 非统一控制流报错）
 * - 支持标量→向量广播（min/max/clamp/step/smoothstep/pow/mix）、mat3(mat4) 截取、dFdy 屏幕方向校正与 MRT 多目标输出
 */
const { extractVertexInputs, preprocessGlsl, parseGlsl } = require('./glsl-parse')

const WGSL_RESERVED = new Set([
  'alias', 'break', 'case', 'const', 'const_assert', 'continue', 'continuing', 'default', 'diagnostic',
  'discard', 'else', 'enable', 'false', 'fn', 'for', 'if', 'let', 'loop', 'override', 'requires', 'return',
  'struct', 'switch', 'true', 'var', 'while',
  'NULL', 'Self', 'abstract', 'active', 'alignas', 'alignof', 'as', 'asm', 'asm_fragment', 'async',
  'attribute', 'auto', 'await', 'become', 'binding_array', 'cast', 'catch', 'class', 'co_await',
  'co_return', 'co_yield', 'coherent', 'column_major', 'common', 'compile', 'compile_fragment', 'concept',
  'const_cast', 'consteval', 'constexpr', 'constinit', 'crate', 'debugger', 'decltype', 'delete', 'demote',
  'demote_to_helper', 'do', 'dynamic_cast', 'enum', 'explicit', 'export', 'extends', 'extern', 'external',
  'fallthrough', 'filter', 'final', 'finally', 'friend', 'from', 'fxgroup', 'get', 'goto', 'groupshared',
  'highp', 'impl', 'implements', 'import', 'inline', 'instanceof', 'interface', 'layout', 'lowp', 'macro',
  'macro_rules', 'match', 'mediump', 'meta', 'mod', 'module', 'move', 'mut', 'mutable', 'namespace', 'new',
  'nil', 'noexcept', 'noinline', 'nointerpolation', 'non_coherent', 'noncoherent', 'noperspective', 'null',
  'nullptr', 'of', 'operator', 'package', 'packoffset', 'partition', 'pass', 'patch', 'pixelfragment',
  'precise', 'precision', 'premerge', 'priv', 'protected', 'pub', 'public', 'readonly', 'ref', 'regardless',
  'register', 'reinterpret_cast', 'require', 'resource', 'restrict', 'row_major', 'samplers', 'self', 'set',
  'shared', 'sizeof', 'smooth', 'snorm', 'static', 'static_assert', 'static_cast', 'std', 'subroutine',
  'super', 'target', 'template', 'this', 'thread_local', 'throw', 'trait', 'try', 'type', 'typedef',
  'typeid', 'typename', 'typeof', 'union', 'unless', 'unorm', 'unsafe', 'unsized', 'use', 'using',
  'varying', 'virtual', 'volatile', 'wgsl', 'where', 'with', 'writeonly', 'yield',
  'vec', 'mat', 'ptr', 'array', 'atomic', 'sampler', 'sampler_comparison', 'bitcast',
  'dpdx', 'dpdy', 'dpdxCoarse', 'dpdyCoarse', 'dpdxFine', 'dpdyFine', 'fwidth', 'fwidthCoarse', 'fwidthFine',
  'inverseSqrt', 'atan2', 'select', 'textureSample', 'textureSampleLevel', 'textureSampleGrad', 'textureSampleBias',
  'textureLoad', 'textureDimensions', 'countOneBits', 'reverseBits', 'firstLeadingBit', 'firstTrailingBit',
])

function safeIdent(name) {
  if (WGSL_RESERVED.has(name) || name.startsWith('_pot_')) return `r_${name}`
  return name
}

const GLSL_TO_WGSL_TYPE = {
  void: 'void', bool: 'bool', int: 'i32', uint: 'u32', float: 'f32',
  vec2: 'vec2<f32>', vec3: 'vec3<f32>', vec4: 'vec4<f32>',
  ivec2: 'vec2<i32>', ivec3: 'vec3<i32>', ivec4: 'vec4<i32>',
  uvec2: 'vec2<u32>', uvec3: 'vec3<u32>', uvec4: 'vec4<u32>',
  bvec2: 'vec2<bool>', bvec3: 'vec3<bool>', bvec4: 'vec4<bool>',
  mat2: 'mat2x2<f32>', mat2x2: 'mat2x2<f32>',
  mat3: 'mat3x3<f32>', mat3x3: 'mat3x3<f32>',
  mat4: 'mat4x4<f32>', mat4x4: 'mat4x4<f32>',
}

function isSamplerType(t) {
  return t === 'sampler2D' || t === 'samplerCube' || t === 'sampler3D' || t === 'sampler2DArray' || t === 'sampler2DShadow'
}

function vecInfo(t) {
  switch (t) {
    case 'float': return { scalar: 'float', n: 1 }
    case 'vec2': return { scalar: 'float', n: 2 }
    case 'vec3': return { scalar: 'float', n: 3 }
    case 'vec4': return { scalar: 'float', n: 4 }
    case 'int': return { scalar: 'int', n: 1 }
    case 'ivec2': return { scalar: 'int', n: 2 }
    case 'ivec3': return { scalar: 'int', n: 3 }
    case 'ivec4': return { scalar: 'int', n: 4 }
    case 'uint': return { scalar: 'uint', n: 1 }
    case 'uvec2': return { scalar: 'uint', n: 2 }
    case 'uvec3': return { scalar: 'uint', n: 3 }
    case 'uvec4': return { scalar: 'uint', n: 4 }
    case 'bool': return { scalar: 'bool', n: 1 }
    case 'bvec2': return { scalar: 'bool', n: 2 }
    case 'bvec3': return { scalar: 'bool', n: 3 }
    case 'bvec4': return { scalar: 'bool', n: 4 }
    default: return null
  }
}

function makeVecType(scalar, n) {
  if (n <= 1) return scalar
  const prefix = scalar === 'float' ? '' : scalar === 'int' ? 'i' : scalar === 'uint' ? 'u' : 'b'
  return `${prefix}vec${n}`
}

function matDims(t) {
  if (t === 'mat2' || t === 'mat2x2') return [2, 2]
  if (t === 'mat3' || t === 'mat3x3') return [3, 3]
  if (t === 'mat4' || t === 'mat4x4') return [4, 4]
  const m = /^mat([234])x([234])$/.exec(t)
  return m ? [Number(m[1]), Number(m[2])] : null
}

function wgslTypeOf(base, arrayLen = null) {
  const w = GLSL_TO_WGSL_TYPE[base] || safeIdent(base)
  return arrayLen != null ? `array<${w}, ${arrayLen}>` : w
}

function zeroValueWgsl(base, arrayLen = null, structs = null) {
  if (arrayLen != null) return `array<${wgslTypeOf(base)}, ${arrayLen}>()`
  if (structs && structs.has(base)) return `${safeIdent(base)}()`
  const w = GLSL_TO_WGSL_TYPE[base]
  if (!w || w === 'void') return ''
  return `${w}()`
}

function typeShortCode(base, arrayLen) {
  return arrayLen != null ? `${base}_a${arrayLen}` : base
}

/** 收集某阶段 AST 的所有顶层项并做可达性分析 */
function analyzeStage(ast) {
  const structs = new Map()
  const uniforms = new Map()
  const stageIns = []
  const stageOuts = []
  const globals = []
  const funcsByName = new Map()
  const allFuncs = []

  for (const item of ast.top) {
    if (item.kind === 'struct') {
      structs.set(item.name, item)
    } else if (item.kind === 'func') {
      allFuncs.push(item)
      let list = funcsByName.get(item.name)
      if (!list) funcsByName.set(item.name, (list = []))
      list.push(item)
    } else if (item.kind === 'varDecl') {
      for (const d of item.decls) {
        if (d.quals.includes('uniform')) uniforms.set(d.name, d)
        else if (d.quals.includes('in')) stageIns.push(d)
        else if (d.quals.includes('out')) stageOuts.push(d)
        else globals.push(d)
      }
    }
  }

  // 从 main() 与全局变量初值出发，标记可达函数与被引用的全局标识符
  const usedIds = new Set()
  const reachableFuncs = new Set()
  const visitExpr = (e) => {
    if (!e) return
    switch (e.kind) {
      case 'id':
        usedIds.add(e.name)
        if (funcsByName.has(e.name)) {
          for (const f of funcsByName.get(e.name)) {
            if (!reachableFuncs.has(f)) {
              reachableFuncs.add(f)
              visitStmt(f.body)
            }
          }
        }
        break
      case 'paren':
      case 'unary':
      case 'postfix':
        visitExpr(e.expr || e.arg)
        break
      case 'binary':
      case 'assign':
      case 'comma':
        visitExpr(e.left)
        visitExpr(e.right)
        break
      case 'ternary':
        visitExpr(e.cond)
        visitExpr(e.thenExpr)
        visitExpr(e.elseExpr)
        break
      case 'index':
        visitExpr(e.object)
        visitExpr(e.index)
        break
      case 'member':
        visitExpr(e.object)
        break
      case 'call':
        visitExpr(e.callee)
        for (const a of e.args) visitExpr(a)
        break
    }
  }
  const visitStmt = (s) => {
    if (!s) return
    switch (s.kind) {
      case 'block': for (const c of s.stmts) visitStmt(c); break
      case 'varDecl': for (const d of s.decls) visitExpr(d.init); break
      case 'if': visitExpr(s.cond); visitStmt(s.thenBranch); visitStmt(s.elseBranch); break
      case 'for': visitStmt(s.init); visitExpr(s.cond); visitExpr(s.step); visitStmt(s.body); break
      case 'while':
      case 'doWhile': visitExpr(s.cond); visitStmt(s.body); break
      case 'return': visitExpr(s.arg); break
      case 'expr': visitExpr(s.expr); break
    }
  }

  for (const g of globals) visitExpr(g.init)
  for (const f of funcsByName.get('main') || []) {
    reachableFuncs.add(f)
    visitStmt(f.body)
  }

  // 给重载函数分配唯一 WGSL 名字
  for (const [name, list] of funcsByName) {
    if (name === 'main') {
      list[0].wgslName = '_pot_user_main'
      continue
    }
    if (list.length === 1) {
      list[0].wgslName = safeIdent(name)
    } else {
      for (const f of list) {
        const suffix = f.params.map((p) => typeShortCode(p.type, p.arrayLen)).join('_') || 'void'
        f.wgslName = `${safeIdent(name)}__${suffix}`
      }
    }
  }

  return { structs, uniforms, stageIns, stageOuts, globals, funcsByName, allFuncs, usedIds, reachableFuncs }
}

/** 计算合并后的 std140/WGSL Uniform 缓冲布局与采样器绑定表 */
function buildUniformAndSamplerLayout(vsInfo, fsInfo) {
  const mergedUniforms = new Map()
  for (const info of [vsInfo, fsInfo]) {
    for (const [name, d] of info.uniforms) {
      if (!vsInfo.usedIds.has(name) && !fsInfo.usedIds.has(name)) continue
      if (!mergedUniforms.has(name)) mergedUniforms.set(name, d)
    }
  }

  const uboFields = []
  const uniformMeta = {}
  const samplers = []
  const samplerMap = new Map()
  let offset = 0

  for (const [name, d] of mergedUniforms) {
    if (isSamplerType(d.type)) {
      const idx = samplers.length
      const texBind = idx * 2 + 1
      const smpBind = idx * 2 + 2
      const kind = name === 'pot_ShadowMap' || d.type === 'sampler2DShadow'
        ? 'depth2d'
        : d.type === 'samplerCube'
          ? 'cube'
          : '2d'
      const entry = [name, texBind, smpBind, kind]
      samplers.push(entry)
      samplerMap.set(name, { name, glslType: d.type, texBind, smpBind, kind })
      continue
    }

    const info = layoutUniformField(name, d.type, d.arrayLen)
    offset = Math.ceil(offset / info.align) * info.align
    uboFields.push({ ...info, name, wgslField: safeIdent(name), offset })
    // [byteOffset, comps, columns, arraySize, arrayStride, matrixStride, baseKind(0=f,1=i,2=u)]
    uniformMeta[name] = [
      offset,
      info.comps,
      info.cols,
      d.arrayLen || 1,
      info.arrayStride,
      info.matrixStride,
      info.baseKind,
    ]
    offset += info.size
  }

  const ubSize = Math.max(16, Math.ceil(offset / 16) * 16)
  return { uboFields, ubSize, uniformMeta, samplers, samplerMap }
}

function layoutUniformField(_name, type, arrayLen) {
  const vi = vecInfo(type)
  const md = matDims(type)
  if (vi) {
    const baseKind = vi.scalar === 'int' || vi.scalar === 'bool' ? 1 : vi.scalar === 'uint' ? 2 : 0
    const wgslScalar = baseKind === 1 ? 'i32' : baseKind === 2 ? 'u32' : 'f32'
    if (arrayLen != null) {
      // WGSL uniform 数组元素必须 16 字节对齐：统一存为 array<vec4<T>, N>，读取时截取分量
      return {
        glslType: type, arrayLen,
        wgslType: `array<vec4<${wgslScalar}>, ${arrayLen}>`,
        align: 16, size: 16 * arrayLen,
        comps: vi.n, cols: 1, arrayStride: 16, matrixStride: 0, baseKind,
        packedVec4Array: vi.n < 4 ? vi.n : 0,
        isBool: vi.scalar === 'bool',
      }
    }
    const align = vi.n === 1 ? 4 : vi.n === 2 ? 8 : 16
    const size = vi.n * 4
    const wgslType = vi.n === 1 ? wgslScalar : `vec${vi.n}<${wgslScalar}>`
    return {
      glslType: type, arrayLen: null, wgslType,
      align, size, comps: vi.n, cols: 1, arrayStride: 0, matrixStride: 0, baseKind,
      packedVec4Array: 0, isBool: vi.scalar === 'bool',
    }
  }
  if (md) {
    const [cols, rows] = md
    if (cols === 3 && rows === 3) {
      const wgslType = arrayLen != null ? `array<mat3x3<f32>, ${arrayLen}>` : 'mat3x3<f32>'
      return {
        glslType: type, arrayLen, wgslType,
        align: 16, size: 48 * (arrayLen || 1),
        comps: 9, cols: 3, arrayStride: arrayLen ? 48 : 0, matrixStride: 16, baseKind: 0,
        packedVec4Array: 0, isBool: false,
      }
    }
    if (cols === 4 && rows === 4) {
      const wgslType = arrayLen != null ? `array<mat4x4<f32>, ${arrayLen}>` : 'mat4x4<f32>'
      return {
        glslType: type, arrayLen, wgslType,
        align: 16, size: 64 * (arrayLen || 1),
        comps: 16, cols: 4, arrayStride: arrayLen ? 64 : 0, matrixStride: 16, baseKind: 0,
        packedVec4Array: 0, isBool: false,
      }
    }
    if (cols === 2 && rows === 2 && arrayLen == null) {
      return {
        glslType: type, arrayLen: null, wgslType: 'mat2x2<f32>',
        align: 8, size: 16, comps: 4, cols: 2, arrayStride: 0, matrixStride: 8, baseKind: 0,
        packedVec4Array: 0, isBool: false,
      }
    }
  }
  throw new Error(`暂不支持的 Uniform 类型：${type}${arrayLen ? `[${arrayLen}]` : ''}`)
}

/** 配对顶点输出与片元输入的 location（对齐 native/pot_gfx/src/compiler.cpp LinkVaryings） */
function linkVaryings(vsInfo, fsInfo) {
  const vsMap = new Map()
  for (const o of vsInfo.stageOuts) vsMap.set(o.name, o)

  const linked = new Map()
  let nextLoc = 0
  for (const fi of fsInfo.stageIns) {
    const vo = vsMap.get(fi.name)
    if (!vo) throw new Error(`片元着色器的输入 ${fi.name} 在顶点着色器中没有对应的 out`)
    const flat = fi.quals.includes('flat') || vo.quals.includes('flat') || /^(u?int|[iu]vec)/.test(fi.type)
    linked.set(fi.name, { loc: nextLoc++, type: fi.type, flat })
  }
  for (const vo of vsInfo.stageOuts) {
    if (!linked.has(vo.name)) {
      const flat = vo.quals.includes('flat') || /^(u?int|[iu]vec)/.test(vo.type)
      linked.set(vo.name, { loc: nextLoc++, type: vo.type, flat })
    }
  }
  return linked
}

/** 将单个阶段（vertex / fragment）生成为完整的 WGSL 源码 */
function emitStageWgsl(stage, info, layout, varyingMap) {
  const uboByName = new Map(layout.uboFields.map((f) => [f.name, f]))
  const inByName = new Map(info.stageIns.map((d) => [d.name, d]))
  const outByName = new Map(info.stageOuts.map((d) => [d.name, d]))
  const globalByName = new Map(info.globals.map((d) => [d.name, d]))

  let neededModHelpers = new Set()
  let usesDiscard = false
  let usesFragCoord = info.usedIds.has('gl_FragCoord')
  let usesFrontFacing = info.usedIds.has('gl_FrontFacing')
  let usesVertexId = info.usedIds.has('gl_VertexID')
  let usesInstanceId = info.usedIds.has('gl_InstanceID')
  let tempCounter = 0

  const lines = []

  // 1. Uniform 块与采样器绑定声明
  lines.push('struct PotUniforms {')
  if (layout.uboFields.length === 0) {
    lines.push('  _pad0: vec4<f32>,')
  } else {
    for (const f of layout.uboFields) {
      lines.push(`  @align(${f.align}) ${f.wgslField}: ${f.wgslType},`)
    }
    const last = layout.uboFields[layout.uboFields.length - 1]
    const end = last.offset + last.size
    if (end < layout.ubSize) {
      // 补齐到 16 字节倍数，确保 WGSL sizeof(PotUniforms) === layout.ubSize
      const rem = (layout.ubSize - end) >> 2
      for (let p = 0; p < rem; p++) lines.push(`  _tail${p}: f32,`)
    }
  }
  lines.push('};')
  lines.push('@group(0) @binding(0) var<uniform> _pot_u: PotUniforms;')

  for (const [, s] of layout.samplerMap) {
    const texType = s.kind === 'depth2d' ? 'texture_depth_2d' : s.kind === 'cube' ? 'texture_cube<f32>' : 'texture_2d<f32>'
    lines.push(`@group(1) @binding(${s.texBind}) var _tex_${s.name}: ${texType};`)
    if (s.kind !== 'depth2d') {
      lines.push(`@group(1) @binding(${s.smpBind}) var _smp_${s.name}: sampler;`)
    }
  }

  // 2. 用户自定义结构体
  for (const [, st] of info.structs) {
    lines.push(`struct ${safeIdent(st.name)} {`)
    for (const f of st.fields) {
      lines.push(`  ${safeIdent(f.name)}: ${wgslTypeOf(f.type, f.arrayLen)},`)
    }
    lines.push('};')
  }

  // 3. 模块级私有桥接变量（使任意深度的辅助函数都能直接读写 varying、out、gl_* 与全局量）
  for (const d of info.stageIns) {
    lines.push(`var<private> _in_${d.name}: ${wgslTypeOf(d.type, d.arrayLen)};`)
  }
  for (const d of info.stageOuts) {
    lines.push(`var<private> _out_${d.name}: ${wgslTypeOf(d.type, d.arrayLen)};`)
  }
  if (stage === 'vertex') {
    lines.push('var<private> _pot_Position: vec4<f32>;')
    if (usesVertexId) lines.push('var<private> _pot_VertexID: i32;')
    if (usesInstanceId) lines.push('var<private> _pot_InstanceID: i32;')
  } else {
    lines.push('var<private> _pot_discarded: bool = false;')
    if (usesFragCoord) lines.push('var<private> _pot_FragCoord: vec4<f32>;')
    if (usesFrontFacing) lines.push('var<private> _pot_FrontFacing: bool;')
  }

  // 4. 顶层常量与可变全局变量（如 grade.frag 的 float uAspect;）
  // 延迟在函数发射时收集依赖，先准备类型环境与表达式发射器
  const globalLines = []
  const funcLines = []

  const resolveVarType = (name, scopes) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].has(name)) return scopes[i].get(name)
    }
    if (inByName.has(name)) { const d = inByName.get(name); return { base: d.type, arrayLen: d.arrayLen } }
    if (outByName.has(name)) { const d = outByName.get(name); return { base: d.type, arrayLen: d.arrayLen } }
    if (uboByName.has(name)) { const u = uboByName.get(name); return { base: u.glslType, arrayLen: u.arrayLen } }
    if (layout.samplerMap.has(name)) { const s = layout.samplerMap.get(name); return { base: s.glslType, arrayLen: null } }
    if (globalByName.has(name)) { const g = globalByName.get(name); return { base: g.type, arrayLen: g.arrayLen } }
    if (name === 'gl_Position' || name === 'gl_FragCoord') return { base: 'vec4', arrayLen: null }
    if (name === 'gl_FrontFacing') return { base: 'bool', arrayLen: null }
    if (name === 'gl_VertexID' || name === 'gl_InstanceID') return { base: 'int', arrayLen: null }
    return { base: 'float', arrayLen: null }
  }

  const swizzleType = (objBase, prop) => {
    const vi = vecInfo(objBase)
    if (!vi) return 'float'
    return makeVecType(vi.scalar, prop.length)
  }

  const inferExprType = (e, scopes) => {
    if (!e) return { base: 'void', arrayLen: null }
    switch (e.kind) {
      case 'float': return { base: 'float', arrayLen: null }
      case 'int': return { base: 'int', arrayLen: null }
      case 'uint': return { base: 'uint', arrayLen: null }
      case 'bool': return { base: 'bool', arrayLen: null }
      case 'id': return resolveVarType(e.name, scopes)
      case 'paren': return inferExprType(e.expr, scopes)
      case 'unary':
      case 'postfix': return inferExprType(e.arg, scopes)
      case 'comma': return inferExprType(e.right, scopes)
      case 'assign': return inferExprType(e.left, scopes)
      case 'ternary': return inferExprType(e.thenExpr, scopes)
      case 'index': {
        const ot = inferExprType(e.object, scopes)
        if (ot.arrayLen != null) return { base: ot.base, arrayLen: null }
        const md = matDims(ot.base)
        if (md) return { base: makeVecType('float', md[1]), arrayLen: null }
        const vi = vecInfo(ot.base)
        if (vi) return { base: vi.scalar, arrayLen: null }
        return { base: 'float', arrayLen: null }
      }
      case 'member': {
        const ot = inferExprType(e.object, scopes)
        if (info.structs.has(ot.base)) {
          const f = info.structs.get(ot.base).fields.find((x) => x.name === e.prop)
          if (f) return { base: f.type, arrayLen: f.arrayLen }
        }
        return { base: swizzleType(ot.base, e.prop), arrayLen: null }
      }
      case 'binary': {
        if (['==', '!=', '<', '<=', '>', '>=', '&&', '||'].includes(e.op)) return { base: 'bool', arrayLen: null }
        const lt = inferExprType(e.left, scopes)
        const rt = inferExprType(e.right, scopes)
        if (e.op === '*') {
          const lm = matDims(lt.base), rm = matDims(rt.base)
          if (lm && rm) return { base: lm[1] === rm[0] ? `mat${rm[0]}x${lm[1]}`.replace('mat2x2', 'mat2').replace('mat3x3', 'mat3').replace('mat4x4', 'mat4') : lt.base, arrayLen: null }
          if (lm && vecInfo(rt.base)) return { base: makeVecType('float', lm[1]), arrayLen: null }
          if (vecInfo(lt.base) && rm) return { base: makeVecType('float', rm[0]), arrayLen: null }
        }
        const lv = vecInfo(lt.base), rv = vecInfo(rt.base)
        if (lv && rv) return { base: lv.n >= rv.n ? lt.base : rt.base, arrayLen: null }
        return lt
      }
      case 'call': {
        if (e.callee.kind === 'id') {
          const fn = e.callee.name
          if (GLSL_TO_WGSL_TYPE[fn] || info.structs.has(fn)) return { base: fn, arrayLen: null }
          const argTypes = e.args.map((a) => inferExprType(a, scopes))
          if (info.funcsByName.has(fn)) {
            const picked = pickOverload(info.funcsByName.get(fn), argTypes)
            return { base: picked.retType, arrayLen: null }
          }
          return inferBuiltinReturn(fn, argTypes)
        }
        return { base: 'float', arrayLen: null }
      }
      default: return { base: 'float', arrayLen: null }
    }
  }

  const pickOverload = (candidates, argTypes) => {
    if (candidates.length === 1) return candidates[0]
    let best = candidates[0]
    let bestScore = -1
    for (const c of candidates) {
      if (c.params.length !== argTypes.length) continue
      let score = 10
      for (let i = 0; i < c.params.length; i++) {
        if (c.params[i].type === argTypes[i].base && (c.params[i].arrayLen ?? null) === (argTypes[i].arrayLen ?? null)) score += 4
        else score -= 1
      }
      if (score > bestScore) { bestScore = score; best = c }
    }
    return best
  }

  const inferBuiltinReturn = (fn, argTypes) => {
    const a0 = argTypes[0]?.base || 'float'
    const a1 = argTypes[1]?.base || a0
    if (['texture', 'texture2D', 'textureCube', 'textureLod', 'textureGrad', 'texture2DGradEXT', 'textureProj', 'texelFetch'].includes(fn)) {
      return { base: 'vec4', arrayLen: null }
    }
    if (fn === 'textureSize') return { base: 'ivec2', arrayLen: null }
    if (['length', 'distance', 'dot', 'determinant'].includes(fn)) return { base: 'float', arrayLen: null }
    if (['any', 'all', 'isnan', 'isinf'].includes(fn)) return { base: 'bool', arrayLen: null }
    if (['lessThan', 'lessThanEqual', 'greaterThan', 'greaterThanEqual', 'equal', 'notEqual', 'not'].includes(fn)) {
      const vi = vecInfo(a0)
      return { base: makeVecType('bool', vi ? vi.n : 2), arrayLen: null }
    }
    if (['min', 'max', 'mod', 'pow', 'atan'].includes(fn) && argTypes.length >= 2) {
      const v0 = vecInfo(a0), v1 = vecInfo(a1)
      if (v0 && v1) return { base: v0.n >= v1.n ? a0 : a1, arrayLen: null }
    }
    if (['clamp', 'mix'].includes(fn)) return { base: a0, arrayLen: null }
    if (fn === 'smoothstep') return { base: argTypes[2]?.base || a0, arrayLen: null }
    if (fn === 'step') return { base: argTypes[1]?.base || a0, arrayLen: null }
    return { base: a0, arrayLen: null }
  }

  // 将标量表达式按目标向量类型广播或标量类型转换
  const castOrBroadcast = (code, fromBase, toBase) => {
    if (fromBase === toBase) return code
    const fv = vecInfo(fromBase), tv = vecInfo(toBase)
    if (!fv || !tv) return code
    if (fv.n === 1 && tv.n > 1) {
      const sCode = fv.scalar === tv.scalar ? code : `${GLSL_TO_WGSL_TYPE[tv.scalar]}(${code})`
      return `${GLSL_TO_WGSL_TYPE[toBase]}(${sCode})`
    }
    if (fv.n === tv.n && fv.scalar !== tv.scalar) {
      return `${GLSL_TO_WGSL_TYPE[toBase]}(${code})`
    }
    return code
  }

  const formatFloat = (v) => {
    if (v.includes('.') || v.includes('e') || v.includes('E')) {
      if (v.startsWith('.')) return '0' + v
      if (v.endsWith('.')) return v + '0'
      return v
    }
    return v + '.0'
  }

  // 检测表达式中是否含带副作用/out 参数的函数调用
  const exprHasOutCall = (e) => {
    if (!e) return false
    if (e.kind === 'call' && e.callee.kind === 'id' && info.funcsByName.has(e.callee.name)) {
      for (const f of info.funcsByName.get(e.callee.name)) {
        if (f.params.some((p) => p.quals.includes('out') || p.quals.includes('inout'))) return true
      }
    }
    for (const k of ['expr', 'arg', 'left', 'right', 'cond', 'thenExpr', 'elseExpr', 'object', 'index']) {
      if (e[k] && exprHasOutCall(e[k])) return true
    }
    if (e.args) for (const a of e.args) if (exprHasOutCall(a)) return true
    return false
  }

  /**
   * 发射表达式；ctx = { scopes, preLines, postLines, nonUniform, paramPtrs, localSamplerMap }
   */
  const emitExpr = (e, ctx) => {
    switch (e.kind) {
      case 'float': return formatFloat(e.value)
      case 'int': return `i32(${e.value})`
      case 'uint': return e.value.toLowerCase().endsWith('u') ? e.value : `${e.value}u`
      case 'bool': return e.value ? 'true' : 'false'
      case 'paren': return `(${emitExpr(e.expr, ctx)})`
      case 'id': return emitIdent(e.name, ctx)
      case 'member': {
        // 统一处理 uniform 压缩数组访问后紧跟成员/swizzle
        const objCode = emitExpr(e.object, ctx)
        const ot = inferExprType(e.object, ctx.scopes)
        if (info.structs.has(ot.base)) return `${objCode}.${safeIdent(e.prop)}`
        // GLSL stpq 纹理坐标别名转换到 xyzw
        const swz = /^[stpq]+$/.test(e.prop)
          ? e.prop.replace(/s/g, 'x').replace(/t/g, 'y').replace(/p/g, 'z').replace(/q/g, 'w')
          : e.prop
        return `${objCode}.${swz}`
      }
      case 'index': {
        // 检查是否为压缩进 vec4 数组的标量/vec2/vec3 uniform 数组
        if (e.object.kind === 'id' && uboByName.has(e.object.name)) {
          const uf = uboByName.get(e.object.name)
          const idxCode = emitExpr(e.index, ctx)
          if (uf.packedVec4Array > 0) {
            const sw = uf.packedVec4Array === 1 ? '.x' : uf.packedVec4Array === 2 ? '.xy' : '.xyz'
            const raw = `_pot_u.${uf.wgslField}[${idxCode}]${sw}`
            return uf.isBool ? `(${raw} != ${uf.packedVec4Array === 1 ? '0' : `vec${uf.packedVec4Array}<i32>(0)`})` : raw
          }
          return `_pot_u.${uf.wgslField}[${idxCode}]`
        }
        return `${emitExpr(e.object, ctx)}[${emitExpr(e.index, ctx)}]`
      }
      case 'unary': {
        if (e.op === '++' || e.op === '--') {
          const target = emitExpr(e.arg, ctx)
          const one = inferExprType(e.arg, ctx.scopes).base === 'float' ? '1.0' : inferExprType(e.arg, ctx.scopes).base === 'uint' ? '1u' : '1'
          ctx.preLines.push(`${target} = ${target} ${e.op === '++' ? '+' : '-'} ${one};`)
          return target
        }
        if (e.op === '+') return emitExpr(e.arg, ctx)
        return `(${e.op}${emitExpr(e.arg, ctx)})`
      }
      case 'postfix': {
        const t = inferExprType(e.arg, ctx.scopes)
        const target = emitExpr(e.arg, ctx)
        const tmp = `_pot_post${tempCounter++}`
        const one = t.base === 'float' ? '1.0' : t.base === 'uint' ? '1u' : '1'
        ctx.preLines.push(`let ${tmp} = ${target};`)
        ctx.preLines.push(`${target} = ${target} ${e.op === '++' ? '+' : '-'} ${one};`)
        return tmp
      }
      case 'assign': {
        // WGSL 不支持对 swizzle（如 v.xy = ... 或 v.xy *= s）直接赋值：展开为分量或构造器写回
        if (e.left.kind === 'member' && !info.structs.has(inferExprType(e.left.object, ctx.scopes).base) && e.left.prop.length > 1) {
          return emitSwizzleAssign(e, ctx)
        }
        const lhs = emitExpr(e.left, ctx)
        const lt = inferExprType(e.left, ctx.scopes)
        const rt = inferExprType(e.right, ctx.scopes)
        let rhs = emitExpr(e.right, ctx)
        if ((e.op === '<<=' || e.op === '>>=') && rt.base !== 'uint') {
          const rvi = vecInfo(rt.base)
          const ut = makeVecType('uint', rvi ? rvi.n : 1)
          rhs = `${GLSL_TO_WGSL_TYPE[ut]}(${rhs})`
        } else if (e.op === '=') {
          rhs = castOrBroadcast(rhs, rt.base, lt.base)
        }
        ctx.preLines.push(`${lhs} ${e.op} ${rhs};`)
        return lhs
      }
      case 'comma': {
        const a = emitExpr(e.left, ctx)
        void a
        return emitExpr(e.right, ctx)
      }
      case 'ternary': {
        const tt = inferExprType(e.thenExpr, ctx.scopes)
        const ft = inferExprType(e.elseExpr, ctx.scopes)
        const condCode = emitExpr(e.cond, ctx)
        // 若含副作用、结构体或处于需要短路求值的分支，提升为局部 var + if/else
        if (info.structs.has(tt.base) || exprHasOutCall(e.thenExpr) || exprHasOutCall(e.elseExpr) || containsTextureSample(e.thenExpr) || containsTextureSample(e.elseExpr)) {
          const tmp = `_pot_tern${tempCounter++}`
          ctx.preLines.push(`var ${tmp}: ${wgslTypeOf(tt.base, tt.arrayLen)};`)
          const thenPre = [], elsePre = []
          const tc = castOrBroadcast(emitExpr(e.thenExpr, { ...ctx, preLines: thenPre, nonUniform: true }), tt.base, tt.base)
          const fc = castOrBroadcast(emitExpr(e.elseExpr, { ...ctx, preLines: elsePre, nonUniform: true }), ft.base, tt.base)
          ctx.preLines.push(`if (${condCode}) {`)
          for (const l of thenPre) ctx.preLines.push('  ' + l)
          ctx.preLines.push(`  ${tmp} = ${tc};`)
          ctx.preLines.push('} else {')
          for (const l of elsePre) ctx.preLines.push('  ' + l)
          ctx.preLines.push(`  ${tmp} = ${fc};`)
          ctx.preLines.push('}')
          return tmp
        }
        const tc = emitExpr(e.thenExpr, ctx)
        const fc = castOrBroadcast(emitExpr(e.elseExpr, ctx), ft.base, tt.base)
        return `select(${fc}, ${tc}, ${condCode})`
      }
      case 'binary': {
        const lt = inferExprType(e.left, ctx.scopes)
        const rt = inferExprType(e.right, ctx.scopes)
        let lc = emitExpr(e.left, ctx)
        let rc = emitExpr(e.right, ctx)
        if (e.op === '<<' || e.op === '>>') {
          const lvi = vecInfo(lt.base), rvi = vecInfo(rt.base)
          const targetN = lvi ? lvi.n : 1
          const ut = makeVecType('uint', targetN)
          if (rvi && (rvi.scalar !== 'uint' || rvi.n !== targetN)) {
            rc = `${GLSL_TO_WGSL_TYPE[ut]}(${rc})`
          }
          return `(${lc} ${e.op} ${rc})`
        }
        // GLSL 允许 mat3 * float 或 vec3 + float（WGSL 原生支持 vec+scalar、mat*scalar，但比较运算 == / != 在向量上 WGSL 返回 vec<bool>）
        if ((e.op === '==' || e.op === '!=') && vecInfo(lt.base)?.n > 1) {
          const cmp = e.op === '==' ? `all(${lc} == ${castOrBroadcast(rc, rt.base, lt.base)})` : `any(${lc} != ${castOrBroadcast(rc, rt.base, lt.base)})`
          return cmp
        }
        return `(${lc} ${e.op} ${rc})`
      }
      case 'call':
        return emitCall(e, ctx)
      default:
        return '0.0'
    }
  }

  const containsTextureSample = (e) => {
    if (!e) return false
    if (e.kind === 'call' && e.callee.kind === 'id' && ['texture', 'texture2D', 'textureCube', 'slTri'].includes(e.callee.name)) return true
    for (const k of ['expr', 'arg', 'left', 'right', 'cond', 'thenExpr', 'elseExpr', 'object', 'index']) {
      if (e[k] && containsTextureSample(e[k])) return true
    }
    if (e.args) for (const a of e.args) if (containsTextureSample(a)) return true
    return false
  }

  const emitSwizzleAssign = (e, ctx) => {
    const objCode = emitExpr(e.left.object, ctx)
    const rt = inferExprType(e.right, ctx.scopes)
    const lt = inferExprType(e.left, ctx.scopes)
    const rhs = castOrBroadcast(emitExpr(e.right, ctx), rt.base, lt.base)
    const tmp = `_pot_swz${tempCounter++}`
    ctx.preLines.push(`let ${tmp} = ${rhs};`)
    const swz = /^[stpq]+$/.test(e.left.prop)
      ? e.left.prop.replace(/s/g, 'x').replace(/t/g, 'y').replace(/p/g, 'z').replace(/q/g, 'w')
      : e.left.prop
    const baseOp = e.op === '=' ? null : e.op.slice(0, -1)
    for (let i = 0; i < swz.length; i++) {
      const ch = swz[i]
      const rv = swz.length === 1 ? tmp : `${tmp}.${'xyzw'[i]}`
      if (baseOp) ctx.preLines.push(`${objCode}.${ch} = ${objCode}.${ch} ${baseOp} ${rv};`)
      else ctx.preLines.push(`${objCode}.${ch} = ${rv};`)
    }
    return objCode
  }

  const emitIdent = (name, ctx) => {
    if (ctx.paramPtrs.has(name)) return `(*${safeIdent(name)})`
    // 局部遮蔽优先于全局与内置变量（如 sea.frag 局部声明 vec3 cameraPosition = ...）
    for (let i = ctx.scopes.length - 1; i >= 0; i--) {
      if (ctx.scopes[i].has(name)) return safeIdent(name)
    }
    if (name === 'gl_Position') return '_pot_Position'
    if (name === 'gl_FragCoord') return '_pot_FragCoord'
    if (name === 'gl_FrontFacing') return '_pot_FrontFacing'
    if (name === 'gl_VertexID') return '_pot_VertexID'
    if (name === 'gl_InstanceID') return '_pot_InstanceID'
    if (inByName.has(name)) return `_in_${name}`
    if (outByName.has(name)) return `_out_${name}`
    if (uboByName.has(name)) {
      const uf = uboByName.get(name)
      if (uf.isBool) return `(_pot_u.${uf.wgslField} != 0)`
      return `_pot_u.${uf.wgslField}`
    }
    return safeIdent(name)
  }

  const resolveSamplerPair = (argExpr, ctx) => {
    if (argExpr.kind === 'id') {
      const nm = argExpr.name
      if (ctx.localSamplerMap.has(nm)) return ctx.localSamplerMap.get(nm)
      if (layout.samplerMap.has(nm)) {
        const s = layout.samplerMap.get(nm)
        return { tex: `_tex_${s.name}`, smp: `_smp_${s.name}`, kind: s.kind }
      }
    }
    return { tex: emitExpr(argExpr, ctx), smp: '', kind: '2d' }
  }

  const emitCall = (e, ctx) => {
    const fn = e.callee.kind === 'id' ? e.callee.name : ''
    const argTypes = e.args.map((a) => inferExprType(a, ctx.scopes))

    // 1. 类型构造器（含 mat3(mat4)、matN(scalar)、vec4(int) 转换）
    if (GLSL_TO_WGSL_TYPE[fn]) {
      return emitTypeCtor(fn, e.args, argTypes, ctx)
    }
    if (info.structs.has(fn)) {
      const argsCode = e.args.map((a) => emitExpr(a, ctx)).join(', ')
      return `${safeIdent(fn)}(${argsCode})`
    }

    // 2. 用户自定义函数调用（支持重载选择、sampler 形参对展开、out/inout 指针临时变量提升）
    if (info.funcsByName.has(fn)) {
      const target = pickOverload(info.funcsByName.get(fn), argTypes)
      const callArgs = []
      const writeBacks = []
      for (let i = 0; i < target.params.length; i++) {
        const p = target.params[i]
        const a = e.args[i]
        if (isSamplerType(p.type)) {
          const sp = resolveSamplerPair(a, ctx)
          callArgs.push(sp.tex)
          if (sp.kind !== 'depth2d') callArgs.push(sp.smp)
          continue
        }
        const isOut = p.quals.includes('out')
        const isInOut = p.quals.includes('inout')
        if (isOut || isInOut) {
          const tmp = `_parg${tempCounter++}`
          const pTypeWgsl = wgslTypeOf(p.type, p.arrayLen)
          if (isInOut) {
            const initVal = castOrBroadcast(emitExpr(a, ctx), argTypes[i].base, p.type)
            ctx.preLines.push(`var ${tmp}: ${pTypeWgsl} = ${initVal};`)
          } else {
            ctx.preLines.push(`var ${tmp}: ${pTypeWgsl};`)
          }
          callArgs.push(`&${tmp}`)
          // 回写到调用方左值（兼容 swizzle、结构体字段、数组下标）
          writeBacks.push({ lhsExpr: a, tmp })
        } else {
          callArgs.push(castOrBroadcast(emitExpr(a, ctx), argTypes[i].base, p.type))
        }
      }
      if (writeBacks.length > 0 && target.retType !== 'void') {
        const retTmp = `_pot_ret${tempCounter++}`
        ctx.preLines.push(`let ${retTmp} = ${target.wgslName}(${callArgs.join(', ')});`)
        for (const wb of writeBacks) {
          emitExpr({ kind: 'assign', op: '=', left: wb.lhsExpr, right: { kind: 'id', name: wb.tmp } }, {
            ...ctx,
            scopes: [...ctx.scopes, new Map([[wb.tmp, inferExprType(wb.lhsExpr, ctx.scopes)]])],
          })
        }
        return retTmp
      }
      const code = `${target.wgslName}(${callArgs.join(', ')})`
      if (writeBacks.length > 0) {
        ctx.preLines.push(`${code};`)
        for (const wb of writeBacks) {
          emitExpr({ kind: 'assign', op: '=', left: wb.lhsExpr, right: { kind: 'id', name: wb.tmp } }, {
            ...ctx,
            scopes: [...ctx.scopes, new Map([[wb.tmp, inferExprType(wb.lhsExpr, ctx.scopes)]])],
          })
        }
        return ''
      }
      return code
    }

    // 3. 纹理内置函数
    if (fn === 'texture' || fn === 'texture2D' || fn === 'textureCube') {
      const sp = resolveSamplerPair(e.args[0], ctx)
      const uv = emitExpr(e.args[1], ctx)
      if (stage === 'vertex' || ctx.nonUniform) {
        return `textureSampleLevel(${sp.tex}, ${sp.smp}, ${uv}, 0.0)`
      }
      if (e.args.length >= 3) {
        return `textureSampleBias(${sp.tex}, ${sp.smp}, ${uv}, ${castOrBroadcast(emitExpr(e.args[2], ctx), argTypes[2].base, 'float')})`
      }
      return `textureSample(${sp.tex}, ${sp.smp}, ${uv})`
    }
    if (fn === 'textureLod') {
      const sp = resolveSamplerPair(e.args[0], ctx)
      const uv = emitExpr(e.args[1], ctx)
      const lod = castOrBroadcast(emitExpr(e.args[2], ctx), argTypes[2].base, 'float')
      return `textureSampleLevel(${sp.tex}, ${sp.smp}, ${uv}, ${lod})`
    }
    if (fn === 'textureGrad' || fn === 'texture2DGradEXT') {
      const sp = resolveSamplerPair(e.args[0], ctx)
      const uv = emitExpr(e.args[1], ctx)
      const gx = emitExpr(e.args[2], ctx)
      const gy = emitExpr(e.args[3], ctx)
      return `textureSampleGrad(${sp.tex}, ${sp.smp}, ${uv}, ${gx}, ${gy})`
    }
    if (fn === 'textureProj') {
      const sp = resolveSamplerPair(e.args[0], ctx)
      const pTmp = `_pot_tp${tempCounter++}`
      ctx.preLines.push(`let ${pTmp} = ${emitExpr(e.args[1], ctx)};`)
      const comp = vecInfo(argTypes[1].base)?.n === 4 ? `${pTmp}.w` : `${pTmp}.z`
      const uv = `(${pTmp}.xy / ${comp})`
      return stage === 'vertex' || ctx.nonUniform
        ? `textureSampleLevel(${sp.tex}, ${sp.smp}, ${uv}, 0.0)`
        : `textureSample(${sp.tex}, ${sp.smp}, ${uv})`
    }
    if (fn === 'texelFetch') {
      const sp = resolveSamplerPair(e.args[0], ctx)
      const coord = emitExpr(e.args[1], ctx)
      const lod = e.args[2] ? castOrBroadcast(emitExpr(e.args[2], ctx), argTypes[2].base, 'int') : '0'
      if (sp.kind === 'depth2d') {
        return `vec4<f32>(textureLoad(${sp.tex}, ${coord}, ${lod}), 0.0, 0.0, 1.0)`
      }
      return `textureLoad(${sp.tex}, ${coord}, ${lod})`
    }
    if (fn === 'textureSize') {
      const sp = resolveSamplerPair(e.args[0], ctx)
      const lod = e.args[1] ? castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, 'int') : '0'
      return `vec2<i32>(textureDimensions(${sp.tex}, ${lod}))`
    }

    // 4. 数学与导数内置函数映射
    if (fn === 'dFdx') return `dpdx(${emitExpr(e.args[0], ctx)})`
    // WebGPU 帧缓冲 Y 轴向下，未翻转投影 Y 时 dpdy 与 OpenGL dFdy 符号相反
    if (fn === 'dFdy') return `(-dpdy(${emitExpr(e.args[0], ctx)}))`
    if (fn === 'fwidth') return `fwidth(${emitExpr(e.args[0], ctx)})`
    if (fn === 'inversesqrt') return `inverseSqrt(${emitExpr(e.args[0], ctx)})`
    if (fn === 'atan' && e.args.length === 2) {
      const t = vecInfo(argTypes[0].base)?.n >= (vecInfo(argTypes[1].base)?.n || 1) ? argTypes[0].base : argTypes[1].base
      return `atan2(${castOrBroadcast(emitExpr(e.args[0], ctx), argTypes[0].base, t)}, ${castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, t)})`
    }
    if (fn === 'mod') {
      const v0 = vecInfo(argTypes[0].base), v1 = vecInfo(argTypes[1].base)
      const targetN = Math.max(v0?.n || 1, v1?.n || 1)
      const targetType = makeVecType('float', targetN)
      neededModHelpers.add(targetN)
      const x = castOrBroadcast(emitExpr(e.args[0], ctx), argTypes[0].base, targetType)
      const y = castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, targetType)
      return `_pot_mod${targetN}(${x}, ${y})`
    }
    if (fn === 'pow') {
      const v0 = vecInfo(argTypes[0].base), v1 = vecInfo(argTypes[1].base)
      const targetType = makeVecType('float', Math.max(v0?.n || 1, v1?.n || 1))
      const x = castOrBroadcast(emitExpr(e.args[0], ctx), argTypes[0].base, targetType)
      const y = castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, targetType)
      const zero = `${GLSL_TO_WGSL_TYPE[targetType]}(1e-8)`
      return `pow(max(${x}, ${zero}), ${y})`
    }
    if (fn === 'min' || fn === 'max') {
      const v0 = vecInfo(argTypes[0].base), v1 = vecInfo(argTypes[1].base)
      const targetType = v0 && v1 ? makeVecType(v0.scalar, Math.max(v0.n, v1.n)) : argTypes[0].base
      return `${fn}(${castOrBroadcast(emitExpr(e.args[0], ctx), argTypes[0].base, targetType)}, ${castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, targetType)})`
    }
    if (fn === 'clamp') {
      const t = argTypes[0].base
      return `clamp(${emitExpr(e.args[0], ctx)}, ${castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, t)}, ${castOrBroadcast(emitExpr(e.args[2], ctx), argTypes[2].base, t)})`
    }
    if (fn === 'step') {
      const t = argTypes[1].base
      return `step(${castOrBroadcast(emitExpr(e.args[0], ctx), argTypes[0].base, t)}, ${emitExpr(e.args[1], ctx)})`
    }
    if (fn === 'smoothstep') {
      const t = argTypes[2].base
      return `smoothstep(${castOrBroadcast(emitExpr(e.args[0], ctx), argTypes[0].base, t)}, ${castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, t)}, ${emitExpr(e.args[2], ctx)})`
    }
    if (fn === 'mix') {
      const t = argTypes[0].base
      const a = emitExpr(e.args[0], ctx)
      const b = castOrBroadcast(emitExpr(e.args[1], ctx), argTypes[1].base, t)
      const wType = argTypes[2].base
      if (vecInfo(wType)?.scalar === 'bool') {
        return `select(${a}, ${b}, ${emitExpr(e.args[2], ctx)})`
      }
      return `mix(${a}, ${b}, ${emitExpr(e.args[2], ctx)})`
    }
    if (fn === 'lessThan') return `(${emitExpr(e.args[0], ctx)} < ${emitExpr(e.args[1], ctx)})`
    if (fn === 'lessThanEqual') return `(${emitExpr(e.args[0], ctx)} <= ${emitExpr(e.args[1], ctx)})`
    if (fn === 'greaterThan') return `(${emitExpr(e.args[0], ctx)} > ${emitExpr(e.args[1], ctx)})`
    if (fn === 'greaterThanEqual') return `(${emitExpr(e.args[0], ctx)} >= ${emitExpr(e.args[1], ctx)})`
    if (fn === 'equal') return `(${emitExpr(e.args[0], ctx)} == ${emitExpr(e.args[1], ctx)})`
    if (fn === 'notEqual') return `(${emitExpr(e.args[0], ctx)} != ${emitExpr(e.args[1], ctx)})`
    if (fn === 'not') return `(!${emitExpr(e.args[0], ctx)})`

    return `${safeIdent(fn)}(${e.args.map((a) => emitExpr(a, ctx)).join(', ')})`
  }

  const emitTypeCtor = (targetBase, args, argTypes, ctx) => {
    const wt = GLSL_TO_WGSL_TYPE[targetBase]
    const md = matDims(targetBase)
    if (md) {
      const [cols, rows] = md
      // mat3(mat4) 截取左上 3x3；mat4(mat3) 补齐单位阵第 4 行列
      if (args.length === 1) {
        const a0Type = argTypes[0].base
        const a0m = matDims(a0Type)
        if (a0m) {
          const tmp = `_pot_mc${tempCounter++}`
          ctx.preLines.push(`let ${tmp} = ${emitExpr(args[0], ctx)};`)
          if (cols === 3 && rows === 3 && a0m[0] === 4) {
            return `mat3x3<f32>(${tmp}[0].xyz, ${tmp}[1].xyz, ${tmp}[2].xyz)`
          }
          if (cols === 2 && rows === 2 && a0m[0] >= 3) {
            return `mat2x2<f32>(${tmp}[0].xy, ${tmp}[1].xy)`
          }
          if (cols === 4 && rows === 4 && a0m[0] === 3) {
            return `mat4x4<f32>(vec4<f32>(${tmp}[0], 0.0), vec4<f32>(${tmp}[1], 0.0), vec4<f32>(${tmp}[2], 0.0), vec4<f32>(0.0, 0.0, 0.0, 1.0))`
          }
        }
        // matN(scalar) 对角阵构造
        if (vecInfo(a0Type)?.n === 1) {
          const sTmp = `_pot_ms${tempCounter++}`
          ctx.preLines.push(`let ${sTmp} = f32(${emitExpr(args[0], ctx)});`)
          const colStrs = []
          for (let c = 0; c < cols; c++) {
            const elems = []
            for (let r = 0; r < rows; r++) elems.push(c === r ? sTmp : '0.0')
            colStrs.push(`vec${rows}<f32>(${elems.join(', ')})`)
          }
          return `${wt}(${colStrs.join(', ')})`
        }
      }
      return `${wt}(${args.map((a) => emitExpr(a, ctx)).join(', ')})`
    }

    const tv = vecInfo(targetBase)
    if (tv) {
      const scalarWgsl = GLSL_TO_WGSL_TYPE[tv.scalar]
      if (tv.n === 1) {
        const a0 = args[0]
        const av = vecInfo(argTypes[0].base)
        const c = emitExpr(a0, ctx)
        if (av && av.n > 1) return `${scalarWgsl}((${c}).x)`
        if (tv.scalar === 'bool') return av?.scalar === 'bool' ? c : `(${c} != ${av?.scalar === 'float' ? '0.0' : av?.scalar === 'uint' ? '0u' : '0'})`
        if (av?.scalar === 'bool') return `select(${scalarWgsl}(0), ${scalarWgsl}(1), ${c})`
        return `${scalarWgsl}(${c})`
      }
      // 向量构造：确保所有标量实参转为匹配的元素标量类型（如 vec3(1, 0, 0) 中 int -> f32）
      const convArgs = args.map((a, idx) => {
        const c = emitExpr(a, ctx)
        const av = vecInfo(argTypes[idx].base)
        if (!av) return c
        if (av.n === 1 && av.scalar !== tv.scalar) {
          if (av.scalar === 'bool') return `select(${scalarWgsl}(0), ${scalarWgsl}(1), ${c})`
          if (tv.scalar === 'bool') return `(${c} != ${av.scalar === 'float' ? '0.0' : av.scalar === 'uint' ? '0u' : '0'})`
          return `${scalarWgsl}(${c})`
        }
        return c
      })
      return `${wt}(${convArgs.join(', ')})`
    }
    return `${wt}(${args.map((a) => emitExpr(a, ctx)).join(', ')})`
  }

  // 检查某局部变量或形参是否在语句树中被赋值修改
  const collectAssignedNames = (stmt, out = new Set()) => {
    const walkE = (e) => {
      if (!e) return
      if (e.kind === 'assign' || e.kind === 'postfix' || (e.kind === 'unary' && (e.op === '++' || e.op === '--'))) {
        let cur = e.left || e.arg
        while (cur && (cur.kind === 'member' || cur.kind === 'index' || cur.kind === 'paren')) cur = cur.object || cur.expr
        if (cur?.kind === 'id') out.add(cur.name)
      }
      if (e.kind === 'call' && e.callee.kind === 'id' && info.funcsByName.has(e.callee.name)) {
        for (const f of info.funcsByName.get(e.callee.name)) {
          f.params.forEach((p, idx) => {
            if ((p.quals.includes('out') || p.quals.includes('inout')) && e.args[idx]) {
              let cur = e.args[idx]
              while (cur && (cur.kind === 'member' || cur.kind === 'index' || cur.kind === 'paren')) cur = cur.object || cur.expr
              if (cur?.kind === 'id') out.add(cur.name)
            }
          })
        }
      }
      for (const k of ['expr', 'arg', 'left', 'right', 'cond', 'thenExpr', 'elseExpr', 'object', 'index']) if (e[k]) walkE(e[k])
      if (e.args) for (const a of e.args) walkE(a)
    }
    const walkS = (s) => {
      if (!s) return
      switch (s.kind) {
        case 'block': for (const c of s.stmts) walkS(c); break
        case 'varDecl': for (const d of s.decls) walkE(d.init); break
        case 'if': walkE(s.cond); walkS(s.thenBranch); walkS(s.elseBranch); break
        case 'for': walkS(s.init); walkE(s.cond); walkE(s.step); walkS(s.body); break
        case 'while':
        case 'doWhile': walkE(s.cond); walkS(s.body); break
        case 'return': walkE(s.arg); break
        case 'expr': walkE(s.expr); break
      }
    }
    walkS(stmt)
    return out
  }

  // 判断条件表达式是否在片元着色器中属于非统一控制流（含 varying / 局部可变状态）
  const isExprNonUniform = (e, scopes) => {
    if (!e) return false
    if (e.kind === 'id') {
      const nm = e.name
      if (nm === 'gl_FragCoord' || nm === 'gl_FrontFacing') return true
      if (inByName.has(nm) || outByName.has(nm)) return true
      for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i].has(nm)) return !scopes[i].get(nm).uniformConst
      }
      return false
    }
    for (const k of ['expr', 'arg', 'left', 'right', 'cond', 'thenExpr', 'elseExpr', 'object', 'index']) {
      if (e[k] && isExprNonUniform(e[k], scopes)) return true
    }
    if (e.args) for (const a of e.args) if (isExprNonUniform(a, scopes)) return true
    return false
  }

  const emitStmt = (s, outLines, indent, ctx) => {
    if (!s || s.kind === 'empty') return
    switch (s.kind) {
      case 'block': {
        outLines.push(`${indent}{`)
        const nextScopes = [...ctx.scopes, new Map()]
        for (const sub of s.stmts) emitStmt(sub, outLines, indent + '  ', { ...ctx, scopes: nextScopes })
        outLines.push(`${indent}}`)
        break
      }
      case 'varDecl': {
        const curScope = ctx.scopes[ctx.scopes.length - 1]
        for (const d of s.decls) {
          const pre = []
          const wType = wgslTypeOf(d.type, d.arrayLen)
          const ident = safeIdent(d.name)
          if (d.init) {
            const it = inferExprType(d.init, ctx.scopes)
            const initCode = castOrBroadcast(emitExpr(d.init, { ...ctx, preLines: pre }), it.base, d.type)
            for (const l of pre) outLines.push(`${indent}${l}`)
            const isConstUniform = d.quals.includes('const') && !isExprNonUniform(d.init, ctx.scopes)
            const kw = d.quals.includes('const') && !ctx.assignedInFn.has(d.name) ? 'let' : 'var'
            outLines.push(`${indent}${kw} ${ident}: ${wType} = ${initCode};`)
            curScope.set(d.name, { base: d.type, arrayLen: d.arrayLen, uniformConst: isConstUniform })
          } else {
            outLines.push(`${indent}var ${ident}: ${wType};`)
            curScope.set(d.name, { base: d.type, arrayLen: d.arrayLen, uniformConst: false })
          }
        }
        break
      }
      case 'if': {
        const pre = []
        const cc = emitExpr(s.cond, { ...ctx, preLines: pre })
        for (const l of pre) outLines.push(`${indent}${l}`)
        const branchNonUniform = ctx.nonUniform || isExprNonUniform(s.cond, ctx.scopes)
        outLines.push(`${indent}if (${cc}) {`)
        const s1 = [...ctx.scopes, new Map()]
        const body1 = s.thenBranch.kind === 'block' ? s.thenBranch.stmts : [s.thenBranch]
        for (const b of body1) emitStmt(b, outLines, indent + '  ', { ...ctx, scopes: s1, nonUniform: branchNonUniform })
        if (s.elseBranch) {
          outLines.push(`${indent}} else {`)
          const s2 = [...ctx.scopes, new Map()]
          const body2 = s.elseBranch.kind === 'block' ? s.elseBranch.stmts : [s.elseBranch]
          for (const b of body2) emitStmt(b, outLines, indent + '  ', { ...ctx, scopes: s2, nonUniform: branchNonUniform })
        }
        outLines.push(`${indent}}`)
        break
      }
      case 'for': {
        const loopScopes = [...ctx.scopes, new Map()]
        const lctx = { ...ctx, scopes: loopScopes }
        const initLines = []
        if (s.init) emitStmt(s.init, initLines, '', lctx)
        const loopNonUniform = ctx.nonUniform || (s.cond ? isExprNonUniform(s.cond, loopScopes) : false)
        const preC = []
        const cc = s.cond ? emitExpr(s.cond, { ...lctx, preLines: preC, nonUniform: loopNonUniform }) : ''
        const preS = []
        if (s.step) emitStmtExpr(s.step, { ...lctx, preLines: preS, nonUniform: loopNonUniform })

        // 标准单初始化、无前置副作用条件、单更新步的循环直接生成原生 WGSL for (...)，便于 D3D12/Metal 展开与寄存器分配
        if (initLines.length <= 1 && preC.length === 0 && preS.length <= 1) {
          const initPart = initLines.length === 1 ? initLines[0].replace(/;\s*$/, '') : ''
          const stepPart = preS.length === 1 ? preS[0].replace(/;\s*$/, '') : ''
          outLines.push(`${indent}for (${initPart}; ${cc}; ${stepPart}) {`)
          const bodyScopes = [...loopScopes, new Map()]
          const bodyStmts = s.body.kind === 'block' ? s.body.stmts : [s.body]
          for (const b of bodyStmts) emitStmt(b, outLines, indent + '  ', { ...lctx, scopes: bodyScopes, nonUniform: loopNonUniform })
          outLines.push(`${indent}}`)
          break
        }

        outLines.push(`${indent}{`)
        for (const il of initLines) outLines.push(`${indent}  ${il}`)
        outLines.push(`${indent}  loop {`)
        if (s.cond) {
          for (const l of preC) outLines.push(`${indent}    ${l}`)
          outLines.push(`${indent}    if (!(${cc})) { break; }`)
        }
        const bodyScopes = [...loopScopes, new Map()]
        const bodyStmts = s.body.kind === 'block' ? s.body.stmts : [s.body]
        for (const b of bodyStmts) emitStmt(b, outLines, indent + '    ', { ...lctx, scopes: bodyScopes, nonUniform: loopNonUniform })
        if (preS.length) {
          outLines.push(`${indent}    continuing {`)
          for (const l of preS) outLines.push(`${indent}      ${l}`)
          outLines.push(`${indent}    }`)
        }
        outLines.push(`${indent}  }`)
        outLines.push(`${indent}}`)
        break
      }
      case 'while': {
        outLines.push(`${indent}loop {`)
        const preC = []
        const cc = emitExpr(s.cond, { ...ctx, preLines: preC })
        for (const l of preC) outLines.push(`${indent}  ${l}`)
        outLines.push(`${indent}  if (!(${cc})) { break; }`)
        const bScopes = [...ctx.scopes, new Map()]
        const bs = s.body.kind === 'block' ? s.body.stmts : [s.body]
        for (const b of bs) emitStmt(b, outLines, indent + '  ', { ...ctx, scopes: bScopes, nonUniform: true })
        outLines.push(`${indent}}`)
        break
      }
      case 'doWhile': {
        outLines.push(`${indent}loop {`)
        const bScopes = [...ctx.scopes, new Map()]
        const bs = s.body.kind === 'block' ? s.body.stmts : [s.body]
        for (const b of bs) emitStmt(b, outLines, indent + '  ', { ...ctx, scopes: bScopes, nonUniform: true })
        outLines.push(`${indent}  continuing {`)
        const preC = []
        const cc = emitExpr(s.cond, { ...ctx, preLines: preC, nonUniform: true })
        for (const l of preC) outLines.push(`${indent}    ${l}`)
        outLines.push(`${indent}    break if !(${cc});`)
        outLines.push(`${indent}  }`)
        outLines.push(`${indent}}`)
        break
      }
      case 'return': {
        if (s.arg) {
          const pre = []
          const ft = inferExprType(s.arg, ctx.scopes)
          const rc = castOrBroadcast(emitExpr(s.arg, { ...ctx, preLines: pre }), ft.base, ctx.fnRetType)
          for (const l of pre) outLines.push(`${indent}${l}`)
          outLines.push(`${indent}return ${rc};`)
        } else {
          outLines.push(`${indent}return;`)
        }
        break
      }
      case 'break': outLines.push(`${indent}break;`); break
      case 'continue': outLines.push(`${indent}continue;`); break
      case 'discard': {
        usesDiscard = true
        // 延迟到 @fragment 末尾统一 discard，避免提前把后续 dpdx/textureSample 变成非统一控制流
        outLines.push(`${indent}_pot_discarded = true;`)
        break
      }
      case 'expr': {
        const pre = []
        emitStmtExpr(s.expr, { ...ctx, preLines: pre })
        for (const l of pre) outLines.push(`${indent}${l}`)
        break
      }
    }
  }

  const emitStmtExpr = (e, ctx) => {
    if (e.kind === 'comma') {
      emitStmtExpr(e.left, ctx)
      emitStmtExpr(e.right, ctx)
      return
    }
    if (e.kind === 'assign' || e.kind === 'postfix' || (e.kind === 'unary' && (e.op === '++' || e.op === '--'))) {
      emitExpr(e, ctx)
      return
    }
    const code = emitExpr(e, ctx)
    if (!code) return
    const et = inferExprType(e, ctx.scopes)
    if (et.base === 'void') ctx.preLines.push(`${code};`)
    else ctx.preLines.push(`_ = ${code};`)
  }

  // 发射全局常量与可变全局量
  const emptyCtx = {
    scopes: [new Map()],
    preLines: [],
    nonUniform: false,
    paramPtrs: new Set(),
    localSamplerMap: new Map(),
    assignedInFn: new Set(),
    fnRetType: 'void',
  }
  for (const g of info.globals) {
    if (!info.usedIds.has(g.name)) continue
    const wType = wgslTypeOf(g.type, g.arrayLen)
    const ident = safeIdent(g.name)
    if (g.init) {
      const it = inferExprType(g.init, emptyCtx.scopes)
      const pre = []
      const ic = castOrBroadcast(emitExpr(g.init, { ...emptyCtx, preLines: pre }), it.base, g.type)
      // WGSL var<private> 初值要求常量表达式：非常量初值在入口开头赋值
      if (g.quals.includes('const') && pre.length === 0 && !/\b_pot_u\b/.test(ic)) {
        globalLines.push(`const ${ident}: ${wType} = ${ic};`)
      } else {
        globalLines.push(`var<private> ${ident}: ${wType};`)
        g._runtimeInit = { pre, ic }
      }
    } else {
      globalLines.push(`var<private> ${ident}: ${wType};`)
    }
  }

  // 发射所有可达函数（含 _pot_user_main）
  for (const f of info.allFuncs) {
    if (!info.reachableFuncs.has(f)) continue
    const assigned = collectAssignedNames(f.body)
    const paramScope = new Map()
    const paramPtrs = new Set()
    const localSamplerMap = new Map()
    const wgslParams = []
    const paramCopies = []

    for (const p of f.params) {
      if (isSamplerType(p.type)) {
        const texP = `_ptex_${p.name}`
        const smpP = `_psmp_${p.name}`
        const kind = p.type === 'samplerCube' ? 'cube' : '2d'
        const texType = kind === 'cube' ? 'texture_cube<f32>' : 'texture_2d<f32>'
        wgslParams.push(`${texP}: ${texType}`, `${smpP}: sampler`)
        localSamplerMap.set(p.name, { tex: texP, smp: smpP, kind })
        paramScope.set(p.name, { base: p.type, arrayLen: null, uniformConst: true })
        continue
      }
      const wType = wgslTypeOf(p.type, p.arrayLen)
      const isPtr = p.quals.includes('out') || p.quals.includes('inout')
      if (isPtr) {
        wgslParams.push(`${safeIdent(p.name)}: ptr<function, ${wType}>`)
        paramPtrs.add(p.name)
        paramScope.set(p.name, { base: p.type, arrayLen: p.arrayLen, uniformConst: false })
      } else if (assigned.has(p.name)) {
        const inName = `_pin_${p.name}`
        wgslParams.push(`${inName}: ${wType}`)
        paramCopies.push(`  var ${safeIdent(p.name)}: ${wType} = ${inName};`)
        paramScope.set(p.name, { base: p.type, arrayLen: p.arrayLen, uniformConst: false })
      } else {
        wgslParams.push(`${safeIdent(p.name)}: ${wType}`)
        paramScope.set(p.name, { base: p.type, arrayLen: p.arrayLen, uniformConst: f.name === 'main' })
      }
    }

    const retHeader = f.retType === 'void' ? '' : ` -> ${wgslTypeOf(f.retType)}`
    funcLines.push(`fn ${f.wgslName}(${wgslParams.join(', ')})${retHeader} {`)
    for (const c of paramCopies) funcLines.push(c)

    const bodyLines = []
    const fctx = {
      scopes: [paramScope],
      preLines: [],
      // 非 main 辅助函数可能从条件分支内被调用：片元阶段内采样统一走安全路径
      nonUniform: stage === 'fragment' && f.name !== 'main',
      paramPtrs,
      localSamplerMap,
      assignedInFn: assigned,
      fnRetType: f.retType,
    }
    for (const s of f.body.stmts) emitStmt(s, bodyLines, '  ', fctx)
    for (const bl of bodyLines) funcLines.push(bl)
    funcLines.push('}')
  }

  // 5. 按需注入 mod 辅助函数
  for (const n of [...neededModHelpers].sort()) {
    const t = n === 1 ? 'f32' : `vec${n}<f32>`
    lines.push(`fn _pot_mod${n}(x: ${t}, y: ${t}) -> ${t} { return x - y * floor(x / y); }`)
  }
  for (const gl of globalLines) lines.push(gl)
  for (const fl of funcLines) lines.push(fl)

  // 6. 生成真正的 @vertex / @fragment 入口包装器
  if (stage === 'vertex') {
    lines.push('struct _PotVsIn {')
    for (const d of info.stageIns) {
      if (!info.usedIds.has(d.name)) continue
      const loc = d.location != null ? d.location : 0
      lines.push(`  @location(${loc}) ${safeIdent(d.name)}: ${wgslTypeOf(d.type, d.arrayLen)},`)
    }
    if (usesVertexId) lines.push('  @builtin(vertex_index) _vid: u32,')
    if (usesInstanceId) lines.push('  @builtin(instance_index) _iid: u32,')
    lines.push('};')

    lines.push('struct _PotVsOut {')
    lines.push('  @builtin(position) _pos: vec4<f32>,')
    for (const d of info.stageOuts) {
      const lv = varyingMap.get(d.name)
      const interp = lv?.flat ? '@interpolate(flat) ' : ''
      lines.push(`  @location(${lv.loc}) ${interp}${safeIdent(d.name)}: ${wgslTypeOf(d.type, d.arrayLen)},`)
    }
    lines.push('};')

    lines.push('@vertex fn main(_in: _PotVsIn) -> _PotVsOut {')
    for (const d of info.stageIns) {
      if (info.usedIds.has(d.name)) lines.push(`  _in_${d.name} = _in.${safeIdent(d.name)};`)
    }
    if (usesVertexId) lines.push('  _pot_VertexID = i32(_in._vid);')
    if (usesInstanceId) lines.push('  _pot_InstanceID = i32(_in._iid);')
    for (const g of info.globals) {
      if (g._runtimeInit && info.usedIds.has(g.name)) {
        for (const l of g._runtimeInit.pre) lines.push('  ' + l)
        lines.push(`  ${safeIdent(g.name)} = ${g._runtimeInit.ic};`)
      }
    }
    lines.push('  _pot_user_main();')
    lines.push('  var _out: _PotVsOut;')
    lines.push('  _out._pos = _pot_Position;')
    for (const d of info.stageOuts) {
      lines.push(`  _out.${safeIdent(d.name)} = _out_${d.name};`)
    }
    lines.push('  return _out;')
    lines.push('}')
  } else {
    lines.push('struct _PotFsIn {')
    if (usesFragCoord) lines.push('  @builtin(position) _fc: vec4<f32>,')
    if (usesFrontFacing) lines.push('  @builtin(front_facing) _ff: bool,')
    for (const d of info.stageIns) {
      const lv = varyingMap.get(d.name)
      const interp = lv?.flat ? '@interpolate(flat) ' : ''
      lines.push(`  @location(${lv.loc}) ${interp}${safeIdent(d.name)}: ${wgslTypeOf(d.type, d.arrayLen)},`)
    }
    lines.push('};')

    lines.push('struct _PotFsOut {')
    const sortedOuts = [...info.stageOuts].sort((a, b) => (a.location ?? 0) - (b.location ?? 0))
    sortedOuts.forEach((d, idx) => {
      const loc = d.location != null ? d.location : idx
      lines.push(`  @location(${loc}) ${safeIdent(d.name)}: ${wgslTypeOf(d.type, d.arrayLen)},`)
    })
    lines.push('};')

    lines.push('@fragment fn main(_in: _PotFsIn) -> _PotFsOut {')
    if (usesFragCoord) lines.push('  _pot_FragCoord = _in._fc;')
    if (usesFrontFacing) lines.push('  _pot_FrontFacing = _in._ff;')
    for (const d of info.stageIns) {
      lines.push(`  _in_${d.name} = _in.${safeIdent(d.name)};`)
    }
    for (const g of info.globals) {
      if (g._runtimeInit && info.usedIds.has(g.name)) {
        for (const l of g._runtimeInit.pre) lines.push('  ' + l)
        lines.push(`  ${safeIdent(g.name)} = ${g._runtimeInit.ic};`)
      }
    }
    lines.push('  _pot_user_main();')
    if (usesDiscard) {
      lines.push('  if (_pot_discarded) { discard; }')
    }
    lines.push('  var _out: _PotFsOut;')
    for (const d of sortedOuts) {
      lines.push(`  _out.${safeIdent(d.name)} = _out_${d.name};`)
    }
    lines.push('  return _out;')
    lines.push('}')
  }

  return {
    code: lines.join('\n'),
    outputs: stage === 'fragment' ? Math.max(1, info.stageOuts.length) : 0,
  }
}

/**
 * 将一对展开后的 GLSL ES (vs, fs) 编译为 PrecompiledWgslEntry
 */
function transpileGlslPairToWgsl(rawVs, rawFs) {
  const inputs = extractVertexInputs(rawVs)
  const vsAst = parseGlsl(preprocessGlsl(rawVs))
  const fsAst = parseGlsl(preprocessGlsl(rawFs))
  const vsInfo = analyzeStage(vsAst)
  const fsInfo = analyzeStage(fsAst)
  const layout = buildUniformAndSamplerLayout(vsInfo, fsInfo)
  const varyingMap = linkVaryings(vsInfo, fsInfo)
  const vsOut = emitStageWgsl('vertex', vsInfo, layout, varyingMap)
  const fsOut = emitStageWgsl('fragment', fsInfo, layout, varyingMap)

  return {
    vs: vsOut.code,
    fs: fsOut.code,
    ubSize: layout.ubSize,
    uniforms: layout.uniformMeta,
    samplers: layout.samplers,
    inputs,
    ...(fsOut.outputs > 1 ? { outputs: fsOut.outputs } : {}),
  }
}

module.exports = { transpileGlslPairToWgsl }
