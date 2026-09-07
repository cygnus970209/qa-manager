import type { QaPriority, TestPlatform, TestRunCaseResult, TestStep } from '~/types/api'

/**
 * 엑셀 붙여넣기 → 테스트 케이스 임포트 파서.
 *
 * 엑셀에서 범위를 복사하면 클립보드에 TSV(탭 구분, 줄바꿈 행 구분) 텍스트가 실린다.
 * 셀 안에 줄바꿈/탭/큰따옴표가 있으면 셀 전체가 큰따옴표로 감싸이고 따옴표는 "" 로 이스케이프된다.
 * 병합 셀은 첫 행에만 값이 있고 아래 행은 빈 칸으로 복사되므로, 메뉴 열은 위 값을 이어받는다.
 *
 * 열 역할(ImportColumnRole)은 제목 행에서 추정하고, 제목 행이 없으면 팀에서 쓰던 엑셀 순서
 * (메뉴 · 테스트 내용 · ANDROID · IOS · PC · 결과 · 비고)를 기본값으로 쓴다. 사용자는 미리보기에서 바꿀 수 있다.
 */

export type ImportColumnRole =
  | 'ignore'
  | 'menu'
  | 'title'
  | 'precondition'
  | 'priority'
  | 'platform:PC'
  | 'platform:ANDROID'
  | 'platform:IOS'
  | 'result'
  | 'note'

export const IMPORT_COLUMN_ROLES: ImportColumnRole[] = [
  'ignore', 'menu', 'title', 'precondition', 'priority',
  'platform:PC', 'platform:ANDROID', 'platform:IOS', 'result', 'note',
]

/** 제목 행이 없을 때의 기본 열 순서 — 팀 엑셀 양식 그대로 */
export const DEFAULT_IMPORT_ROLES: ImportColumnRole[] = [
  'menu', 'title', 'platform:ANDROID', 'platform:IOS', 'platform:PC', 'result', 'note',
]

const PLATFORM_ORDER: TestPlatform[] = ['PC', 'ANDROID', 'IOS']

/** 엑셀 클립보드 TSV 파싱. 따옴표 셀 안의 줄바꿈·탭을 보존하고, 완전히 빈 행은 버린다. */
export function parseTsv(text: string): string[][] {
  const src = text.replace(/\r\n?/g, '\n')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let cellStart = true

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; continue }
        quoted = false
        continue
      }
      cell += ch
      continue
    }
    if (ch === '"' && cellStart) { quoted = true; cellStart = false; continue }
    if (ch === '\t') { row.push(cell); cell = ''; cellStart = true; continue }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; cellStart = true; continue }
    cell += ch
    cellStart = false
  }
  row.push(cell)
  rows.push(row)
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

/* ── 제목 행 → 역할 추정. 넓게 매칭되는 title 은 마지막에 검사한다. ── */
const HEADER_PATTERNS: { role: ImportColumnRole; re: RegExp }[] = [
  { role: 'menu', re: /^(메뉴|카테고리|분류|폴더|스위트|기능|화면|영역|menu|category|folder|suite|feature|screen|area)$/i },
  { role: 'precondition', re: /(사전|전제|선행|precondition|pre-?condition|prereq)/i },
  { role: 'priority', re: /(우선|중요도|priority|severity)/i },
  { role: 'platform:ANDROID', re: /(android|안드로이드|안드|aos|galaxy|갤럭시)/i },
  { role: 'platform:IOS', re: /(ios|아이폰|iphone|ipad|아이패드)/i },
  { role: 'platform:PC', re: /(^|[^a-z])(pc|web)([^a-z]|$)|웹|데스크|desktop|브라우저|browser/i },
  { role: 'result', re: /(결과|판정|result|status|pass|verdict)/i },
  { role: 'note', re: /(비고|메모|note|remark|comment|첨부|증적|참고)/i },
  { role: 'title', re: /(내용|항목|제목|케이스|시나리오|설명|test|case|title|scenario|description|name)/i },
]

export function guessColumnRoles(header: string[]): ImportColumnRole[] {
  const used = new Set<ImportColumnRole>()
  return header.map((h) => {
    const t = h.trim()
    if (!t) return 'ignore'
    for (const p of HEADER_PATTERNS) {
      if (!used.has(p.role) && p.re.test(t)) {
        used.add(p.role)
        return p.role
      }
    }
    return 'ignore'
  })
}

/** 첫 행이 제목 행인지 추정 — 역할이 2개 이상 인식되고 그중 제목 또는 메뉴가 있으면 */
export function looksLikeHeader(firstRow: string[]): boolean {
  const roles = guessColumnRoles(firstRow)
  const recognized = roles.filter((r) => r !== 'ignore')
  return recognized.length >= 2 && (roles.includes('title') || roles.includes('menu'))
}

export function defaultRolesFor(columnCount: number): ImportColumnRole[] {
  return Array.from({ length: columnCount }, (_, i) => DEFAULT_IMPORT_ROLES[i] ?? 'ignore')
}

/* ── 결과 셀 해석. 팀마다 O/X, P/F, 통과/실패 등 표기가 달라 넓게 받는다. ── */
const RESULT_TOKENS: [TestRunCaseResult, RegExp][] = [
  ['SKIP', /^(s|skip|skipped|n\/a|na|-|—|–|해당\s*없음|미해당|제외|건너뜀|생략)$/i],
  ['BLOCKED', /^(b|block|blocked|차단|보류|hold|불가|막힘)$/i],
  ['PASS', /^(o|ok|p|pass|passed|통과|성공|정상|완료|y|yes|v|✓|✔|○|◯|●|◎)$/i],
  ['FAIL', /^(x|f|fail|failed|ng|실패|오류|에러|버그|불량|n|no|✗|✕|×|✘)$/i],
]

export function parseResultCell(cell: string): TestRunCaseResult | null {
  const t = cell.trim()
  if (!t) return null
  for (const [r, re] of RESULT_TOKENS) if (re.test(t)) return r
  // "X - 결제 버튼 안 눌림" 처럼 코멘트가 붙은 경우 앞 토큰만 본다
  const head = t.split(/[\s:\-–—(/,]/)[0] ?? ''
  if (head && head !== t) {
    for (const [r, re] of RESULT_TOKENS) if (re.test(head)) return r
  }
  return null
}

export function parsePriorityCell(cell: string): QaPriority {
  const t = cell.trim().toLowerCase()
  if (/^(낮음|low|l|하|minor|4)$/.test(t)) return 'low'
  if (/^(높음|high|h|상|major|2)$/.test(t)) return 'high'
  if (/^(긴급|critical|urgent|blocker|최상|c|1)$/.test(t)) return 'critical'
  return 'medium'
}

export interface ImportRow {
  /** 원본 행 번호(1부터, 제목 행 포함) — 미리보기/오류 표시용 */
  line: number
  menu: string
  title: string
  steps: TestStep[]
  precondition: string | null
  priority: QaPriority
  /** 플랫폼별 결과 (플랫폼 열이 매핑된 경우) */
  results: Partial<Record<TestPlatform, TestRunCaseResult>>
  /** 공통 결과 열 */
  commonResult: TestRunCaseResult | null
  /** 해석하지 못한 결과 원문 — 대기(PENDING)로 남는다 */
  unknownResults: string[]
  note: string
}

function cellAt(row: string[], roles: ImportColumnRole[], role: ImportColumnRole): string {
  const idx = roles.indexOf(role)
  return idx >= 0 ? (row[idx] ?? '') : ''
}

/**
 * 파싱된 행 + 역할 → 임포트 행.
 * - 제목 셀이 여러 줄이면 첫 줄은 제목, 나머지 줄은 단계(행동)로 쪼갠다.
 * - 메뉴가 빈 칸이면 위 행의 메뉴를 이어받는다(병합 셀 복사 대응).
 * - 제목이 비어 있는 행(구분선·소계 등)은 건너뛴다.
 */
export function buildImportRows(rows: string[][], roles: ImportColumnRole[], skipHeader: boolean): ImportRow[] {
  const out: ImportRow[] = []
  let lastMenu = ''
  const platformRoles = PLATFORM_ORDER.filter((p) => roles.includes(`platform:${p}` as ImportColumnRole))
  const hasCommonResult = roles.includes('result')

  rows.forEach((row, i) => {
    if (skipHeader && i === 0) return

    const menuRaw = cellAt(row, roles, 'menu').trim()
    if (menuRaw) lastMenu = menuRaw

    const titleLines = cellAt(row, roles, 'title').split('\n').map((s) => s.trim()).filter(Boolean)
    const title = (titleLines[0] ?? '').slice(0, 200)
    if (!title) return

    const steps: TestStep[] = titleLines.slice(1).map((line) => ({ action: line.slice(0, 500), expected: '' }))

    const results: Partial<Record<TestPlatform, TestRunCaseResult>> = {}
    const unknownResults: string[] = []
    for (const p of platformRoles) {
      const raw = cellAt(row, roles, `platform:${p}` as ImportColumnRole)
      const r = parseResultCell(raw)
      if (r) results[p] = r
      else if (raw.trim()) unknownResults.push(raw.trim())
    }
    let commonResult: TestRunCaseResult | null = null
    if (hasCommonResult) {
      const raw = cellAt(row, roles, 'result')
      commonResult = parseResultCell(raw)
      if (!commonResult && raw.trim()) unknownResults.push(raw.trim())
    }

    const precondition = cellAt(row, roles, 'precondition').trim()
    out.push({
      line: i + 1,
      menu: lastMenu,
      title,
      steps,
      precondition: precondition ? precondition.slice(0, 2000) : null,
      priority: roles.includes('priority') ? parsePriorityCell(cellAt(row, roles, 'priority')) : 'medium',
      results,
      commonResult,
      unknownResults,
      note: cellAt(row, roles, 'note').trim(),
    })
  })
  return out
}

export interface ImportSummary {
  caseCount: number
  /** 등장 순서대로의 메뉴 이름(빈 메뉴 제외) */
  menus: string[]
  /** 결과가 하나라도 있는 플랫폼 — 런 생성 시 플랫폼 목록이 된다 */
  platforms: TestPlatform[]
  /** 공통 결과 열에 값이 있는지 */
  hasCommonResult: boolean
  /** 해석된 결과 칸 수 */
  resultCount: number
  /** 해석 실패한 결과 원문 샘플(중복 제거) */
  unknownSamples: string[]
}

export function summarizeImport(rows: ImportRow[]): ImportSummary {
  const menus: string[] = []
  const platformSet = new Set<TestPlatform>()
  let resultCount = 0
  let hasCommonResult = false
  const unknown = new Set<string>()
  for (const r of rows) {
    if (r.menu && !menus.includes(r.menu)) menus.push(r.menu)
    for (const p of PLATFORM_ORDER) {
      if (r.results[p]) { platformSet.add(p); resultCount++ }
    }
    if (r.commonResult) { hasCommonResult = true; resultCount++ }
    for (const u of r.unknownResults) unknown.add(u)
  }
  return {
    caseCount: rows.length,
    menus,
    platforms: PLATFORM_ORDER.filter((p) => platformSet.has(p)),
    hasCommonResult,
    resultCount,
    unknownSamples: [...unknown].slice(0, 5),
  }
}
