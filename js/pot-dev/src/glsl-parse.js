/**
 * GLSL ES 300/310 预处理器、词法分析器与递归下降 AST 解析器（009 第 3.2 节）。
 * 纯 JS 实现，零外部二进制或 WASM 依赖，供 pot-dev web 离线将游戏与套件着色器转译为 WGSL。
 */

const TYPE_COMPS = { float: 1, vec2: 2, vec3: 3, vec4: 4, int: 1, ivec2: 2, ivec3: 3, ivec4: 4, uint: 1, uvec2: 2, uvec3: 3, uvec4: 4 }

/** 在剥离注释前提取顶点着色器 location 5..15 的自定义/实例输入声明 */
function extractVertexInputs(rawVs) {
  const inputs = {}
  const re = /layout\s*\(\s*location\s*=\s*(\d+)\s*\)\s*in\s+(?:highp\s+|mediump\s+|lowp\s+)?(\w+)\s+(\w+)\s*;[ \t]*(\/\/\s*pot:instance)?/g
  for (let m; (m = re.exec(rawVs));) {
    const loc = Number(m[1])
    if (loc < 5 || loc > 15) continue
    inputs[String(loc)] = [m[3], TYPE_COMPS[m[2]] || 4, !!m[4]]
  }
  return inputs
}

/** 剥离块注释与行注释（保留换行符维持行结构） */
function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i]
    const c2 = src[i + 1]
    if (c === '/' && c2 === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i++
    } else if (c === '/' && c2 === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i++
      }
      i += 2
    } else {
      out += c
      i++
    }
  }
  return out
}

/** 对单行文本展开对象宏与带参函数宏（带递归防环集合） */
function expandMacros(text, macros, blocked = new Set()) {
  if (!macros.size || !text) return text
  let out = ''
  let i = 0
  const n = text.length
  const isIdStart = (ch) => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_'
  const isIdPart = (ch) => isIdStart(ch) || (ch >= '0' && ch <= '9')

  while (i < n) {
    const ch = text[i]
    if (!isIdStart(ch)) {
      // 数字字面量如 1e-4 或 0xffu 整体跳过，避免把后缀 u/f 当成宏名
      if (ch >= '0' && ch <= '9') {
        let j = i
        while (j < n && (isIdPart(text[j]) || text[j] === '.')) {
          if ((text[j] === 'e' || text[j] === 'E') && (text[j + 1] === '+' || text[j + 1] === '-')) j += 2
          else j++
        }
        out += text.slice(i, j)
        i = j
        continue
      }
      out += ch
      i++
      continue
    }
    let j = i + 1
    while (j < n && isIdPart(text[j])) j++
    const name = text.slice(i, j)
    const mac = !blocked.has(name) ? macros.get(name) : undefined
    if (!mac) {
      out += name
      i = j
      continue
    }
    if (mac.params === null) {
      const nextBlocked = new Set(blocked)
      nextBlocked.add(name)
      out += expandMacros(mac.body, macros, nextBlocked)
      i = j
      continue
    }
    // 函数式宏：跳过空白找 '('
    let k = j
    while (k < n && (text[k] === ' ' || text[k] === '\t' || text[k] === '\n')) k++
    if (text[k] !== '(') {
      out += name
      i = j
      continue
    }
    k++
    let depth = 1
    const args = []
    let cur = ''
    while (k < n && depth > 0) {
      const c = text[k++]
      if (c === '(') {
        depth++
        cur += c
      } else if (c === ')') {
        depth--
        if (depth > 0) cur += c
      } else if (c === ',' && depth === 1) {
        args.push(cur.trim())
        cur = ''
      } else {
        cur += c
      }
    }
    if (mac.params.length > 0 || cur.trim().length > 0) args.push(cur.trim())
    const argMap = new Map()
    for (let p = 0; p < mac.params.length; p++) {
      argMap.set(mac.params[p], expandMacros(args[p] ?? '', macros, blocked))
    }
    // 替换宏体中的形参标识符
    let replaced = ''
    let bi = 0
    const b = mac.body
    while (bi < b.length) {
      if (isIdStart(b[bi])) {
        let bj = bi + 1
        while (bj < b.length && isIdPart(b[bj])) bj++
        const id = b.slice(bi, bj)
        replaced += argMap.has(id) ? argMap.get(id) : id
        bi = bj
      } else {
        replaced += b[bi++]
      }
    }
    const nextBlocked = new Set(blocked)
    nextBlocked.add(name)
    out += expandMacros(replaced, macros, nextBlocked)
    i = k
  }
  return out
}

/** 计算 #if / #elif 整数条件表达式 */
function evalIfExpr(expr, macros) {
  // 先处理 defined(X) 与 defined X
  let s = expr.replace(/\bdefined\s*\(\s*([A-Za-z_]\w*)\s*\)/g, (_m, id) => (macros.has(id) ? '1' : '0'))
  s = s.replace(/\bdefined\s+([A-Za-z_]\w*)/g, (_m, id) => (macros.has(id) ? '1' : '0'))
  s = expandMacros(s, macros)
  // 剩余未定义标识符按 GLSL 预处理规范视为 0；去掉整数 u/U 后缀
  s = s.replace(/\b0x[0-9a-fA-F]+[uU]?\b|\b\d+[uU]\b|\b([A-Za-z_]\w*)\b/g, (m, id) => {
    if (id) return id === 'true' ? '1' : '0'
    return m.replace(/[uU]$/, '')
  })
  try {
    const tokens = []
    const re = /\s*(<<|>>|<=|>=|==|!=|&&|\|\||[()!~+\-*/%<>^&|?:]|0x[0-9a-fA-F]+|\d+)\s*/gy
    let pos = 0
    while (pos < s.length) {
      re.lastIndex = pos
      const m = re.exec(s)
      if (!m) return 0
      tokens.push(m[1])
      pos = re.lastIndex
    }
    let idx = 0
    const peek = () => tokens[idx]
    const next = () => tokens[idx++]
    const parseTernary = () => {
      let c = parseOr()
      if (peek() === '?') {
        next()
        const t = parseTernary()
        if (peek() === ':') next()
        const f = parseTernary()
        return c ? t : f
      }
      return c
    }
    const parseOr = () => { let l = parseAnd(); while (peek() === '||') { next(); const r = parseAnd(); l = l || r ? 1 : 0 } return l }
    const parseAnd = () => { let l = parseBitOr(); while (peek() === '&&') { next(); const r = parseBitOr(); l = l && r ? 1 : 0 } return l }
    const parseBitOr = () => { let l = parseBitXor(); while (peek() === '|') { next(); l = l | parseBitXor() } return l }
    const parseBitXor = () => { let l = parseBitAnd(); while (peek() === '^') { next(); l = l ^ parseBitAnd() } return l }
    const parseBitAnd = () => { let l = parseEq(); while (peek() === '&') { next(); l = l & parseEq() } return l }
    const parseEq = () => {
      let l = parseRel()
      while (peek() === '==' || peek() === '!=') { const op = next(); const r = parseRel(); l = (op === '==' ? l === r : l !== r) ? 1 : 0 }
      return l
    }
    const parseRel = () => {
      let l = parseShift()
      while (peek() === '<' || peek() === '<=' || peek() === '>' || peek() === '>=') {
        const op = next(); const r = parseShift()
        l = (op === '<' ? l < r : op === '<=' ? l <= r : op === '>' ? l > r : l >= r) ? 1 : 0
      }
      return l
    }
    const parseShift = () => {
      let l = parseAdd()
      while (peek() === '<<' || peek() === '>>') { const op = next(); const r = parseAdd(); l = op === '<<' ? l << r : l >> r }
      return l
    }
    const parseAdd = () => {
      let l = parseMul()
      while (peek() === '+' || peek() === '-') { const op = next(); const r = parseMul(); l = op === '+' ? l + r : l - r }
      return l
    }
    const parseMul = () => {
      let l = parseUnary()
      while (peek() === '*' || peek() === '/' || peek() === '%') {
        const op = next(); const r = parseUnary()
        l = op === '*' ? Math.imul(l, r) : op === '/' ? (r ? Math.trunc(l / r) : 0) : (r ? l % r : 0)
      }
      return l
    }
    const parseUnary = () => {
      const t = peek()
      if (t === '!') { next(); return parseUnary() ? 0 : 1 }
      if (t === '~') { next(); return ~parseUnary() }
      if (t === '+') { next(); return +parseUnary() }
      if (t === '-') { next(); return -parseUnary() }
      if (t === '(') { next(); const v = parseTernary(); if (peek() === ')') next(); return v }
      const n = next()
      return n ? Number(n) | 0 : 0
    }
    return parseTernary() !== 0
  } catch {
    return false
  }
}

/** 完整 GLSL 宏预处理：展开 #define/#if/#ifdef/#elif/#else/#endif */
function preprocessGlsl(raw) {
  let clean = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  clean = stripComments(clean)
  // 合并行尾反斜杠续行
  clean = clean.replace(/\\\n/g, ' ')

  const lines = clean.split('\n')
  const macros = new Map()
  // stack 元素：{ parentActive, matched, active }
  const stack = []
  const isActive = () => (stack.length === 0 ? true : stack[stack.length - 1].active)
  const out = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const dm = /^\s*#\s*(\w+)(.*)$/.exec(line)
    if (!dm) {
      if (isActive()) out.push(expandMacros(line, macros))
      continue
    }
    const dir = dm[1]
    const rest = dm[2].trim()
    if (dir === 'ifdef' || dir === 'ifndef') {
      const pa = isActive()
      const cond = pa && (dir === 'ifdef' ? macros.has(rest.split(/\s+/)[0]) : !macros.has(rest.split(/\s+/)[0]))
      stack.push({ parentActive: pa, matched: cond, active: cond })
    } else if (dir === 'if') {
      const pa = isActive()
      const cond = pa && evalIfExpr(rest, macros)
      stack.push({ parentActive: pa, matched: cond, active: cond })
    } else if (dir === 'elif') {
      const top = stack[stack.length - 1]
      if (top) {
        if (!top.parentActive || top.matched) top.active = false
        else {
          const cond = evalIfExpr(rest, macros)
          top.active = cond
          if (cond) top.matched = true
        }
      }
    } else if (dir === 'else') {
      const top = stack[stack.length - 1]
      if (top) {
        top.active = top.parentActive && !top.matched
        top.matched = true
      }
    } else if (dir === 'endif') {
      stack.pop()
    } else if (!isActive()) {
      continue
    } else if (dir === 'define') {
      // 紧邻左括号才是函数式宏：#define FOO(a, b) ...；#define FOO (a + b) 是对象宏
      const fm = /^([A-Za-z_]\w*)\(([^)]*)\)\s*(.*)$/.exec(rest)
      if (fm) {
        const params = fm[2].trim() ? fm[2].split(',').map((s) => s.trim()) : []
        macros.set(fm[1], { params, body: fm[3] })
      } else {
        const om = /^([A-Za-z_]\w*)(?:\s+(.*))?$/.exec(rest)
        if (om) macros.set(om[1], { params: null, body: om[2] ?? '1' })
      }
    } else if (dir === 'undef') {
      macros.delete(rest.split(/\s+/)[0])
    }
    // #version / #line / #extension / #pragma 忽略
  }
  return expandMacros(out.join('\n'), macros)
}

const MULTI_PUNCS = ['<<=', '>>=', '+=', '-=', '*=', '/=', '%=', '&=', '^=', '|=', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||', '++', '--']

function tokenizeGlsl(src) {
  const tokens = []
  let i = 0
  const n = src.length
  const isAlpha = (c) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_'
  const isDigit = (c) => c >= '0' && c <= '9'

  while (i < n) {
    const c = src[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++
      continue
    }
    if (isAlpha(c)) {
      let j = i + 1
      while (j < n && (isAlpha(src[j]) || isDigit(src[j]))) j++
      tokens.push({ k: 'id', v: src.slice(i, j) })
      i = j
      continue
    }
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1]))) {
      let j = i
      let isFloat = false
      if (c === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        j += 2
        while (j < n && /[0-9a-fA-F]/.test(src[j])) j++
        let isUint = false
        if (src[j] === 'u' || src[j] === 'U') { isUint = true; j++ }
        tokens.push({ k: isUint ? 'uint' : 'int', v: src.slice(i, j) })
        i = j
        continue
      }
      while (j < n && isDigit(src[j])) j++
      if (src[j] === '.') {
        isFloat = true
        j++
        while (j < n && isDigit(src[j])) j++
      }
      if (src[j] === 'e' || src[j] === 'E') {
        isFloat = true
        j++
        if (src[j] === '+' || src[j] === '-') j++
        while (j < n && isDigit(src[j])) j++
      }
      if (isFloat) {
        if (src[j] === 'f' || src[j] === 'F') j++
        tokens.push({ k: 'float', v: src.slice(i, j).replace(/[fF]$/, '') })
      } else if (src[j] === 'u' || src[j] === 'U') {
        j++
        tokens.push({ k: 'uint', v: src.slice(i, j) })
      } else {
        tokens.push({ k: 'int', v: src.slice(i, j) })
      }
      i = j
      continue
    }
    let matched = ''
    for (const mp of MULTI_PUNCS) {
      if (src.startsWith(mp, i)) {
        matched = mp
        break
      }
    }
    if (matched) {
      tokens.push({ k: 'punc', v: matched })
      i += matched.length
    } else {
      tokens.push({ k: 'punc', v: c })
      i++
    }
  }
  tokens.push({ k: 'eof', v: '' })
  return tokens
}

const QUALIFIERS = new Set(['const', 'in', 'out', 'inout', 'uniform', 'flat', 'smooth', 'centroid', 'highp', 'mediump', 'lowp', 'invariant'])
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '<<=', '>>=', '&=', '^=', '|='])

function parseGlsl(src) {
  const tokens = tokenizeGlsl(src)
  let pos = 0
  const structs = new Map()
  const peek = (off = 0) => tokens[pos + off] || tokens[tokens.length - 1]
  const next = () => tokens[pos++]
  const eat = (v) => (peek().v === v ? (pos++, true) : false)
  const expect = (v) => {
    const t = next()
    if (t.v !== v) throw new Error(`GLSL 语法错误：期望 '${v}'，实际为 '${t.v}' (token #${pos})`)
    return t
  }

  const parseQualifiers = () => {
    const quals = []
    let location = null
    while (true) {
      const t = peek()
      if (t.v === 'layout') {
        next()
        expect('(')
        let depth = 1
        while (depth > 0 && peek().k !== 'eof') {
          const cur = next()
          if (cur.v === '(') depth++
          else if (cur.v === ')') depth--
          else if (cur.v === 'location' && eat('=')) {
            location = Number(next().v)
          }
        }
        continue
      }
      if (QUALIFIERS.has(t.v)) {
        quals.push(next().v)
        continue
      }
      break
    }
    return { quals, location }
  }

  const parseTypeSpec = () => {
    const t = next()
    let base = t.v
    let arrayLen = null
    if (eat('[')) {
      const e = parseExpr()
      expect(']')
      arrayLen = evalConstInt(e)
    }
    return { base, arrayLen }
  }

  const evalConstInt = (e) => {
    if (!e) return 0
    if (e.kind === 'int' || e.kind === 'uint') return parseInt(e.value, 10)
    if (e.kind === 'unary' && e.op === '-') return -evalConstInt(e.arg)
    if (e.kind === 'binary') {
      const l = evalConstInt(e.left), r = evalConstInt(e.right)
      if (e.op === '+') return l + r
      if (e.op === '-') return l - r
      if (e.op === '*') return l * r
      if (e.op === '/') return Math.trunc(l / r)
    }
    return 0
  }

  // ---- 表达式 ----
  const parseExpr = () => {
    let left = parseAssign()
    while (eat(',')) left = { kind: 'comma', left, right: parseAssign() }
    return left
  }

  const parseAssign = () => {
    const left = parseTernary()
    if (ASSIGN_OPS.has(peek().v)) {
      const op = next().v
      return { kind: 'assign', op, left, right: parseAssign() }
    }
    return left
  }

  const parseTernary = () => {
    const cond = parseOr()
    if (eat('?')) {
      const thenExpr = parseExpr()
      expect(':')
      const elseExpr = parseAssign()
      return { kind: 'ternary', cond, thenExpr, elseExpr }
    }
    return cond
  }

  const makeBin = (sub, ops) => () => {
    let l = sub()
    while (ops.includes(peek().v)) {
      const op = next().v
      l = { kind: 'binary', op, left: l, right: sub() }
    }
    return l
  }

  const parseMul = () => {
    let l = parseUnary()
    while (peek().v === '*' || peek().v === '/' || peek().v === '%') {
      const op = next().v
      l = { kind: 'binary', op, left: l, right: parseUnary() }
    }
    return l
  }
  const parseAdd = makeBin(parseMul, ['+', '-'])
  const parseShift = makeBin(parseAdd, ['<<', '>>'])
  const parseRel = makeBin(parseShift, ['<', '<=', '>', '>='])
  const parseEq = makeBin(parseRel, ['==', '!='])
  const parseBitAnd = makeBin(parseEq, ['&'])
  const parseBitXor = makeBin(parseBitAnd, ['^'])
  const parseBitOr = makeBin(parseBitXor, ['|'])
  const parseAnd = makeBin(parseBitOr, ['&&'])
  const parseOr = makeBin(parseAnd, ['||'])

  const parseUnary = () => {
    const v = peek().v
    if (v === '+' || v === '-' || v === '!' || v === '~' || v === '++' || v === '--') {
      next()
      return { kind: 'unary', op: v, arg: parseUnary() }
    }
    return parsePostfix()
  }

  const parsePostfix = () => {
    let expr = parsePrimary()
    while (true) {
      if (eat('(')) {
        const args = []
        if (!eat(')')) {
          do { args.push(parseAssign()) } while (eat(','))
          expect(')')
        }
        expr = { kind: 'call', callee: expr, args }
      } else if (eat('[')) {
        const index = parseExpr()
        expect(']')
        expr = { kind: 'index', object: expr, index }
      } else if (eat('.')) {
        const prop = next().v
        expr = { kind: 'member', object: expr, prop }
      } else if (peek().v === '++' || peek().v === '--') {
        expr = { kind: 'postfix', op: next().v, arg: expr }
      } else {
        break
      }
    }
    return expr
  }

  const parsePrimary = () => {
    const t = peek()
    if (eat('(')) {
      const e = parseExpr()
      expect(')')
      return { kind: 'paren', expr: e }
    }
    if (t.k === 'float' || t.k === 'int' || t.k === 'uint') {
      next()
      return { kind: t.k, value: t.v }
    }
    if (t.v === 'true' || t.v === 'false') {
      next()
      return { kind: 'bool', value: t.v === 'true' }
    }
    if (t.k === 'id') {
      next()
      return { kind: 'id', name: t.v }
    }
    throw new Error(`GLSL 表达式无法解析 token '${t.v}' (#${pos})`)
  }

  // ---- 语句 ----
  const isTypeStart = () => {
    let off = 0
    while (QUALIFIERS.has(peek(off).v)) off++
    const t = peek(off)
    if (t.k !== 'id') return false
    const BuiltinTypes = new Set([
      'void', 'bool', 'int', 'uint', 'float',
      'vec2', 'vec3', 'vec4', 'bvec2', 'bvec3', 'bvec4', 'ivec2', 'ivec3', 'ivec4', 'uvec2', 'uvec3', 'uvec4',
      'mat2', 'mat3', 'mat4', 'mat2x2', 'mat2x3', 'mat2x4', 'mat3x2', 'mat3x3', 'mat3x4', 'mat4x2', 'mat4x3', 'mat4x4',
    ])
    if (!BuiltinTypes.has(t.v) && !structs.has(t.v)) return false
    // 区分构造函数调用 vec3(...) 与变量声明 vec3 v
    const after = peek(off + 1)
    if (after.v === '(') return false
    if (after.v === '[' && peek(off + 3)?.v === '(') return false
    return true
  }

  const parseVarDeclAfterType = (quals, location, typeSpec) => {
    const decls = []
    do {
      const name = next().v
      let arrayLen = typeSpec.arrayLen
      if (eat('[')) {
        arrayLen = peek().v === ']' ? null : evalConstInt(parseExpr())
        expect(']')
      }
      const init = eat('=') ? parseAssign() : null
      decls.push({ name, type: typeSpec.base, arrayLen, quals, location, init })
    } while (eat(','))
    expect(';')
    return { kind: 'varDecl', decls }
  }

  const parseStmt = () => {
    if (eat(';')) return { kind: 'empty' }
    if (peek().v === '{') return parseBlock()
    if (eat('if')) {
      expect('(')
      const cond = parseExpr()
      expect(')')
      const thenBranch = parseStmt()
      const elseBranch = eat('else') ? parseStmt() : null
      return { kind: 'if', cond, thenBranch, elseBranch }
    }
    if (eat('for')) {
      expect('(')
      let init = null
      if (!eat(';')) {
        if (isTypeStart()) {
          const { quals, location } = parseQualifiers()
          init = parseVarDeclAfterType(quals, location, parseTypeSpec())
        } else {
          init = { kind: 'expr', expr: parseExpr() }
          expect(';')
        }
      }
      const cond = peek().v === ';' ? null : parseExpr()
      expect(';')
      const step = peek().v === ')' ? null : parseExpr()
      expect(')')
      return { kind: 'for', init, cond, step, body: parseStmt() }
    }
    if (eat('while')) {
      expect('(')
      const cond = parseExpr()
      expect(')')
      return { kind: 'while', cond, body: parseStmt() }
    }
    if (eat('do')) {
      const body = parseStmt()
      expect('while')
      expect('(')
      const cond = parseExpr()
      expect(')')
      expect(';')
      return { kind: 'doWhile', body, cond }
    }
    if (eat('return')) {
      const arg = peek().v === ';' ? null : parseExpr()
      expect(';')
      return { kind: 'return', arg }
    }
    if (eat('break')) { expect(';'); return { kind: 'break' } }
    if (eat('continue')) { expect(';'); return { kind: 'continue' } }
    if (eat('discard')) { expect(';'); return { kind: 'discard' } }
    if (isTypeStart()) {
      const { quals, location } = parseQualifiers()
      return parseVarDeclAfterType(quals, location, parseTypeSpec())
    }
    const expr = parseExpr()
    expect(';')
    return { kind: 'expr', expr }
  }

  const parseBlock = () => {
    expect('{')
    const stmts = []
    while (peek().v !== '}' && peek().k !== 'eof') stmts.push(parseStmt())
    expect('}')
    return { kind: 'block', stmts }
  }

  // ---- 顶层声明 ----
  const top = []
  while (peek().k !== 'eof') {
    if (eat(';')) continue
    if (eat('precision')) {
      while (peek().v !== ';' && peek().k !== 'eof') next()
      eat(';')
      continue
    }
    const { quals, location } = parseQualifiers()
    if (eat('struct')) {
      const name = next().v
      expect('{')
      const fields = []
      while (!eat('}') && peek().k !== 'eof') {
        const fq = parseQualifiers()
        const ft = parseTypeSpec()
        do {
          const fname = next().v
          let farr = ft.arrayLen
          if (eat('[')) { farr = evalConstInt(parseExpr()); expect(']') }
          fields.push({ name: fname, type: ft.base, arrayLen: farr, quals: fq.quals })
        } while (eat(','))
        expect(';')
      }
      structs.set(name, fields)
      top.push({ kind: 'struct', name, fields })
      if (!eat(';')) {
        top.push(parseVarDeclAfterType(quals, location, { base: name, arrayLen: null }))
      }
      continue
    }
    // invariant gl_Position; 等无类型限定声明跳过
    if (quals.includes('invariant') && peek(1).v === ';') {
      next(); expect(';')
      continue
    }
    const typeSpec = parseTypeSpec()
    const name = next().v
    if (eat('(')) {
      const params = []
      if (!eat(')')) {
        do {
          if (peek().v === 'void' && peek(1).v === ')') { next(); break }
          const pq = parseQualifiers()
          const pt = parseTypeSpec()
          const pname = peek().v === ',' || peek().v === ')' ? `_p${params.length}` : next().v
          let parr = pt.arrayLen
          if (eat('[')) { parr = evalConstInt(parseExpr()); expect(']') }
          params.push({ name: pname, type: pt.base, arrayLen: parr, quals: pq.quals })
        } while (eat(','))
        expect(')')
      }
      if (eat(';')) {
        // 函数前置声明忽略，以后续真实定义为准
        continue
      }
      const body = parseBlock()
      top.push({ kind: 'func', name, retType: typeSpec.base, params, body })
    } else {
      pos-- // 退回 name，复用多声明解析
      top.push(parseVarDeclAfterType(quals, location, typeSpec))
    }
  }
  return { top, structs }
}

module.exports = { extractVertexInputs, preprocessGlsl, tokenizeGlsl, parseGlsl }
