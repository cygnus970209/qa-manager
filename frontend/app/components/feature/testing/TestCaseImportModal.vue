<script setup lang="ts">
import { ClipboardPaste, LoaderCircle, TriangleAlert } from '@lucide/vue'
import AppDialog from '~/components/base/AppDialog.vue'
import AppSelect from '~/components/base/AppSelect.vue'
import type { SelectOption } from '~/composables/useSelectOptions'
import {
  buildImportRows,
  defaultRolesFor,
  guessColumnRoles,
  IMPORT_COLUMN_ROLES,
  looksLikeHeader,
  parseTsv,
  summarizeImport,
  type ImportColumnRole,
  type ImportRow,
} from '~/utils/testCaseImport'
import type { ProjectUpdate, TestCase, TestCaseCreateRequest, TestRunCase, TestRunCaseResult, TestSuite } from '~/types/api'

/**
 * 엑셀에서 복사한 표를 붙여넣어 테스트 케이스를 일괄 생성하는 모달.
 *
 * 1. 붙여넣기 → TSV 파싱, 제목 행 여부·열 역할 자동 추정 (미리보기에서 수정 가능)
 * 2. 메뉴 열 → 폴더(없으면 생성), 테스트 내용 → 케이스 제목(+여러 줄이면 단계)
 * 3. 옵션: 플랫폼별 결과·비고를 선택한 업데이트의 테스트 실행 기록으로 함께 가져오기
 *
 * 기존 API(폴더 생성 · 케이스 bulk 생성 · 실행 생성 · 실행 항목 PATCH)만 쓰므로 데모 모드에서도 동작한다.
 */
const props = defineProps<{
  open: boolean
  projectId: number
  suites: TestSuite[]
  updates: ProjectUpdate[]
}>()
const emit = defineEmits<{
  close: []
  imported: [payload: { cases: TestCase[]; suites: TestSuite[]; runId: number | null }]
}>()

const testing = useTesting()
const { t } = useI18n()

const text = ref('')
const rows = ref<string[][]>([])
const hasHeader = ref(false)
const roles = ref<ImportColumnRole[]>([])
const importResults = ref(true)
const updateId = ref<number | null>(null)
const runName = ref('')
const submitting = ref(false)
const progress = ref<{ done: number; total: number } | null>(null)
const error = ref<string | null>(null)
const textareaRef = ref<HTMLTextAreaElement | null>(null)

/** 열 순서로 정렬된 업데이트 옵션 — 배포완료가 아닌 것을 기본 선택 */
const updateOptions = computed<SelectOption<number | null>[]>(() =>
  props.updates.map((u) => ({ value: u.id, label: `${u.version} · ${u.title}` })),
)

watch(() => props.open, (v) => {
  if (!v) return
  text.value = ''
  rows.value = []
  roles.value = []
  hasHeader.value = false
  importResults.value = true
  error.value = null
  progress.value = null
  updateId.value = props.updates.find((u) => u.status !== 'released')?.id ?? props.updates[0]?.id ?? null
  runName.value = t('testcase.import.defaultRunName', { date: new Date().toISOString().slice(0, 10) })
  nextTick(() => textareaRef.value?.focus())
})

const columnCount = computed(() => rows.value.reduce((m, r) => Math.max(m, r.length), 0))

function resetRoles() {
  const first = rows.value[0]
  if (!first) { roles.value = []; return }
  const guessed = hasHeader.value ? guessColumnRoles(first) : defaultRolesFor(columnCount.value)
  roles.value = Array.from({ length: columnCount.value }, (_, i) => guessed[i] ?? 'ignore')
}

watch(text, (v) => {
  rows.value = parseTsv(v)
  hasHeader.value = rows.value.length > 0 ? looksLikeHeader(rows.value[0]!) : false
  resetRoles()
})
/** 사용자가 제목 행 체크를 바꾸면 역할을 다시 추정한다 (수동 매핑은 그 뒤에 하도록) */
function onToggleHeader() {
  hasHeader.value = !hasHeader.value
  resetRoles()
}

const roleOptions = computed<SelectOption<ImportColumnRole>[]>(() =>
  IMPORT_COLUMN_ROLES.map((r) => ({ value: r, label: t(`testcase.import.role.${r.replace(':', '_')}`) })),
)

/** 한 역할은 한 열에만 — 다른 열에서 같은 역할을 고르면 기존 열은 무시로 돌린다 */
function setRole(idx: number, role: ImportColumnRole) {
  const next = [...roles.value]
  if (role !== 'ignore') {
    next.forEach((r, i) => { if (i !== idx && r === role) next[i] = 'ignore' })
  }
  next[idx] = role
  roles.value = next
}

const importRows = computed<ImportRow[]>(() => buildImportRows(rows.value, roles.value, hasHeader.value))
const summary = computed(() => summarizeImport(importRows.value))
const hasTitleColumn = computed(() => roles.value.includes('title'))
const canImportResults = computed(() => summary.value.resultCount > 0 && props.updates.length > 0)
const willImportResults = computed(() => importResults.value && canImportResults.value && updateId.value != null)

/** 새로 만들어질 폴더 수 (기존 폴더와 이름이 같으면 재사용) */
const newFolderCount = computed(() => {
  const existing = new Set(props.suites.map((s) => s.name.trim().toLowerCase()))
  return summary.value.menus.filter((m) => !existing.has(m.toLowerCase())).length
})

const PREVIEW_LIMIT = 8
const previewRows = computed(() => importRows.value.slice(0, PREVIEW_LIMIT))
const platformLabel = (p: string) => (p === 'PC' ? 'PC' : p === 'ANDROID' ? 'Android' : 'iOS')

const canSubmit = computed(() =>
  !submitting.value && hasTitleColumn.value && importRows.value.length > 0 && (!willImportResults.value || runName.value.trim() !== ''),
)

/** 동시 요청 수를 제한해 순서대로 처리 (실행 항목 PATCH 가 수백 건일 수 있다) */
async function runLimited<T>(tasks: (() => Promise<T>)[], limit: number, onDone?: () => void): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length)
  let next = 0
  async function worker() {
    while (next < tasks.length) {
      const i = next++
      try {
        results[i] = { status: 'fulfilled', value: await tasks[i]!() }
      } catch (reason) {
        results[i] = { status: 'rejected', reason }
      }
      onDone?.()
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker))
  return results
}

async function onSubmit() {
  if (!canSubmit.value) return
  submitting.value = true
  error.value = null
  const createdCases: TestCase[] = []
  const createdSuites: TestSuite[] = []
  let runId: number | null = null
  try {
    /* 1. 메뉴 → 폴더 (같은 이름은 재사용, 없으면 생성) */
    const suiteByName = new Map(props.suites.map((s) => [s.name.trim().toLowerCase(), s] as const))
    for (const menu of summary.value.menus) {
      const key = menu.toLowerCase()
      if (suiteByName.has(key)) continue
      const created = await testing.createSuite(props.projectId, menu.slice(0, 100))
      suiteByName.set(key, created)
      createdSuites.push(created)
    }

    /* 2. 폴더별로 묶어 케이스 bulk 생성. 반환 순서 = 요청 순서이므로 행과 1:1 로 짝 지운다. */
    const groups = new Map<number | null, ImportRow[]>()
    for (const r of importRows.value) {
      const sid = r.menu ? suiteByName.get(r.menu.toLowerCase())?.id ?? null : null
      const arr = groups.get(sid) ?? []
      arr.push(r)
      groups.set(sid, arr)
    }
    const rowByCaseId = new Map<number, ImportRow>()
    const orderedCaseIds: number[] = []
    const CHUNK = 200
    for (const [suiteId, groupRows] of groups) {
      for (let i = 0; i < groupRows.length; i += CHUNK) {
        const chunk = groupRows.slice(i, i + CHUNK)
        const body: TestCaseCreateRequest[] = chunk.map((r) => ({
          title: r.title,
          precondition: r.precondition,
          steps: r.steps,
          priority: r.priority,
        }))
        const created = await testing.bulkCreateCases(props.projectId, { suiteId, cases: body })
        created.forEach((c, j) => {
          createdCases.push(c)
          orderedCaseIds.push(c.id)
          const row = chunk[j]
          if (row) rowByCaseId.set(c.id, row)
        })
      }
    }

    /* 3. 결과 → 테스트 실행 (선택) */
    if (willImportResults.value && updateId.value != null) {
      const platforms = summary.value.platforms
      const detail = await testing.createRun(updateId.value, {
        name: runName.value.trim().slice(0, 150),
        caseIds: orderedCaseIds,
        platforms: platforms.length > 0 ? platforms : undefined,
      })
      runId = detail.run.id

      // 행별로 첫 실행 항목을 기억해, 결과가 하나도 없는 행의 비고를 붙일 자리로 쓴다
      const firstRcOfCase = new Map<number, TestRunCase>()
      const patches: (() => Promise<TestRunCase>)[] = []
      for (const rc of detail.cases) {
        if (rc.caseId == null) continue
        const row = rowByCaseId.get(rc.caseId)
        if (!row) continue
        if (!firstRcOfCase.has(rc.caseId)) firstRcOfCase.set(rc.caseId, rc)
        const result = rc.platform ? row.results[rc.platform] ?? null : row.commonResult
        const hasAnyResult = Object.keys(row.results).length > 0 || row.commonResult != null
        const attachNote = row.note && (result != null || (!hasAnyResult && firstRcOfCase.get(rc.caseId)?.id === rc.id))
        if (result == null && !attachNote) continue
        const body: { result?: TestRunCaseResult; note?: string } = {}
        if (result) body.result = result
        if (attachNote) body.note = row.note.slice(0, 4000)
        patches.push(() => testing.updateRunCase(rc.id, body))
      }
      progress.value = { done: 0, total: patches.length }
      const settled = await runLimited(patches, 6, () => { if (progress.value) progress.value.done++ })
      const failed = settled.filter((s) => s.status === 'rejected').length
      if (failed > 0) {
        error.value = t('testcase.import.partialFailed', { n: failed })
      }
    }

    emit('imported', { cases: createdCases, suites: createdSuites, runId })
    if (!error.value) emit('close')
  } catch (e: any) {
    console.error('TestCaseImportModal failed', e)
    // 이미 만들어진 케이스는 목록에 반영해 두고 오류를 보인다
    if (createdCases.length > 0) emit('imported', { cases: createdCases, suites: createdSuites, runId })
    error.value = e?.data?.message ?? t('testcase.import.failed')
  } finally {
    submitting.value = false
    progress.value = null
  }
}
</script>

<template>
  <AppDialog :open="open" :title="$t('testcase.import.title')" max-width="max-w-4xl" @close="!submitting && emit('close')">
    <div class="space-y-4">
      <!-- 1. 붙여넣기 -->
      <label class="block">
        <span class="block text-xs font-medium text-slate-600 dark:text-slate-300">{{ $t('testcase.import.pasteLabel') }}</span>
        <textarea
          ref="textareaRef"
          v-model="text"
          :rows="rows.length > 0 ? 3 : 8"
          spellcheck="false"
          :placeholder="$t('testcase.import.pastePlaceholder')"
          class="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 font-mono text-xs leading-relaxed focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder-slate-500"
        />
      </label>

      <div v-if="rows.length === 0" class="flex items-start gap-2 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-500 dark:bg-slate-800/50 dark:text-slate-400">
        <ClipboardPaste class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{{ $t('testcase.import.hint') }}</span>
      </div>

      <template v-else>
        <!-- 2. 열 매핑 + 미리보기 -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-medium text-slate-600 dark:text-slate-300">{{ $t('testcase.import.previewLabel') }}</span>
          <label class="flex cursor-pointer select-none items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
            <input
              type="checkbox"
              :checked="hasHeader"
              class="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 accent-emerald-600 focus:ring-emerald-500 dark:border-slate-600 dark:bg-slate-900"
              @change="onToggleHeader"
            />
            {{ $t('testcase.import.hasHeader') }}
          </label>
        </div>

        <div class="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
          <table class="w-full text-left text-xs">
            <thead>
              <!-- 역할 선택 행 -->
              <tr class="bg-slate-50 dark:bg-slate-800/50">
                <th class="w-8 px-2 py-1.5 text-slate-400 dark:text-slate-500">#</th>
                <th v-for="(role, i) in roles" :key="i" class="min-w-[9rem] px-1.5 py-1.5">
                  <AppSelect
                    :model-value="role"
                    :options="roleOptions"
                    size="xs"
                    :trigger-class="role === 'ignore' ? 'text-slate-400 dark:text-slate-500' : 'font-medium text-emerald-700 dark:text-emerald-400'"
                    @update:model-value="(v) => setRole(i, v as ImportColumnRole)"
                  />
                </th>
              </tr>
              <!-- 원본 제목 행 -->
              <tr v-if="hasHeader" class="border-b border-slate-100 bg-slate-50/60 dark:border-slate-800 dark:bg-slate-800/30">
                <th class="px-2 py-1.5 font-normal text-slate-400 dark:text-slate-500">1</th>
                <th v-for="(_, i) in roles" :key="i" class="truncate px-2 py-1.5 font-medium text-slate-500 dark:text-slate-400">
                  {{ rows[0]?.[i] ?? '' }}
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
              <tr v-for="r in previewRows" :key="r.line">
                <td class="px-2 py-1.5 tabular-nums text-slate-400 dark:text-slate-500">{{ r.line }}</td>
                <td
                  v-for="(_, i) in roles"
                  :key="i"
                  :class="['max-w-[16rem] truncate px-2 py-1.5', roles[i] === 'ignore' ? 'text-slate-300 dark:text-slate-600' : 'text-slate-700 dark:text-slate-200']"
                  :title="rows[r.line - 1]?.[i] ?? ''"
                >
                  {{ (rows[r.line - 1]?.[i] ?? '').split('\n')[0] }}
                </td>
              </tr>
              <tr v-if="importRows.length > PREVIEW_LIMIT">
                <td :colspan="roles.length + 1" class="px-2 py-1.5 text-center text-slate-400 dark:text-slate-500">
                  {{ $t('testcase.import.previewMore', { n: importRows.length - PREVIEW_LIMIT }) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 요약 / 경고 -->
        <p v-if="!hasTitleColumn" class="flex items-start gap-1.5 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:bg-amber-500/10 dark:text-amber-400">
          <TriangleAlert class="mt-0.5 h-3.5 w-3.5 shrink-0" />{{ $t('testcase.import.noTitle') }}
        </p>
        <p v-else-if="importRows.length === 0" class="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:bg-amber-500/10 dark:text-amber-400">
          {{ $t('testcase.import.noRows') }}
        </p>
        <div v-else class="space-y-1 text-xs text-slate-600 dark:text-slate-300">
          <p>
            {{ $t('testcase.import.summary', { cases: summary.caseCount, folders: summary.menus.length, newFolders: newFolderCount }) }}
            <span v-if="summary.menus.length === 0" class="text-slate-400 dark:text-slate-500">· {{ $t('testcase.import.menuUnsorted') }}</span>
          </p>
          <p class="text-slate-400 dark:text-slate-500">{{ $t('testcase.import.stepsFromLines') }}</p>
        </div>

        <!-- 3. 결과 가져오기 옵션 -->
        <div v-if="hasTitleColumn && importRows.length > 0" class="rounded-lg border border-slate-200 p-3 dark:border-slate-800">
          <label :class="['flex select-none items-center gap-2 text-sm', canImportResults ? 'cursor-pointer text-slate-700 dark:text-slate-200' : 'cursor-not-allowed text-slate-400 dark:text-slate-500']">
            <input
              v-model="importResults"
              type="checkbox"
              :disabled="!canImportResults"
              class="h-4 w-4 rounded border-slate-300 text-emerald-600 accent-emerald-600 focus:ring-emerald-500 dark:border-slate-600 dark:bg-slate-900"
            />
            {{ $t('testcase.import.importResults') }}
          </label>
          <p v-if="summary.resultCount === 0" class="mt-1 text-xs text-slate-400 dark:text-slate-500">{{ $t('testcase.import.noResults') }}</p>
          <p v-else-if="updates.length === 0" class="mt-1 text-xs text-amber-600 dark:text-amber-400">{{ $t('testcase.import.noUpdates') }}</p>
          <template v-else>
            <p class="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {{ $t('testcase.import.importResultsHint', {
                platforms: summary.platforms.length > 0 ? summary.platforms.map(platformLabel).join(' · ') : $t('testrun.platform.common'),
                n: summary.resultCount,
              }) }}
            </p>
            <p v-if="summary.unknownSamples.length > 0" class="mt-1 text-xs text-amber-600 dark:text-amber-400">
              {{ $t('testcase.import.unknownResults', { samples: summary.unknownSamples.join(', ') }) }}
            </p>
            <div v-if="importResults" class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label class="block">
                <span class="block text-xs font-medium text-slate-600 dark:text-slate-300">{{ $t('testcase.import.updateLabel') }}</span>
                <AppSelect v-model="updateId" class="mt-1" size="md" :options="updateOptions" />
              </label>
              <label class="block">
                <span class="block text-xs font-medium text-slate-600 dark:text-slate-300">{{ $t('testcase.import.runNameLabel') }}</span>
                <input
                  v-model="runName"
                  type="text"
                  maxlength="150"
                  class="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
              </label>
            </div>
          </template>
        </div>
      </template>

      <p v-if="error" class="rounded bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/10 dark:text-red-400">{{ error }}</p>
    </div>

    <template #footer>
      <button
        type="button"
        :disabled="submitting"
        class="rounded-md border border-slate-200 px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-60 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800/60"
        @click="emit('close')"
      >{{ error ? $t('common.actions.close') : $t('common.actions.cancel') }}</button>
      <span v-if="progress" class="mr-auto inline-flex items-center gap-1.5 self-center text-xs tabular-nums text-slate-400 dark:text-slate-500">
        <LoaderCircle class="h-3.5 w-3.5 animate-spin" />
        {{ $t('testcase.import.progress', { done: progress.done, total: progress.total }) }}
      </span>
      <button
        type="button"
        :disabled="!canSubmit"
        class="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
        @click="onSubmit"
      >
        <LoaderCircle v-if="submitting" class="h-3.5 w-3.5 animate-spin" />
        {{ submitting ? $t('common.state.saving') : $t('testcase.import.submit', { n: importRows.length }) }}
      </button>
    </template>
  </AppDialog>
</template>
