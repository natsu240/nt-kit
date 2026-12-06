import { checkHeader, eachObject, escapeHtml, type Json, need, oneOf, type Rendered, renderHeader, renderStats, renderTableHead } from './page'

const COLUMN_KINDS = ['text', 'number', 'ratio', 'tags', 'note'] as const

export function checkTable(data: Json): string[] {
  const errors: string[] = []
  checkHeader(errors, data)
  const keys = new Set<string>()
  eachObject(errors, data, 'columns', '$', (column, path) => {
    if (need(errors, column, 'key', 'string', path)) keys.add(String(column.key))
    need(errors, column, 'label', 'string', path)
    need(errors, column, 'kind', 'string', path, true)
    oneOf(errors, column, 'kind', COLUMN_KINDS, path)
    need(errors, column, 'width', 'number', path, true)
    need(errors, column, 'sub', 'string', path, true)
    need(errors, column, 'detail', 'string', path, true)
    need(errors, column, 'emptyLabel', 'string', path, true)
  })
  eachObject(
    errors,
    data,
    'filters',
    '$',
    (filter, path) => {
      need(errors, filter, 'label', 'string', path)
      if (need(errors, filter, 'key', 'string', path) && !keys.has(String(filter.key))) errors.push(`${path}.key: columns に無いキー "${String(filter.key)}"`)
      need(errors, filter, 'empty', 'boolean', path, true)
      if (filter.value === undefined && filter.empty !== true) errors.push(`${path}: value か empty: true のどちらかを書け`)
    },
    true,
  )
  if (need(errors, data, 'vote', 'object', '$', true)) need(errors, data.vote as Json, 'label', 'string', '$.vote', true)
  need(errors, data, 'votes', 'object', '$', true)
  eachObject(errors, data, 'rows', '$', (row, path) => {
    need(errors, row, 'group', 'string', path, true)
    if (data.vote !== undefined) need(errors, row, 'id', 'string', path)
  })
  return errors
}

export function renderTable(data: Json): Rendered {
  const columns = data.columns as { key: string; label: string; width?: number }[]
  const vote = data.vote as Json | undefined
  const head = renderTableHead(vote === undefined ? columns : [...columns, { key: '__vote', label: vote.label ?? '判定', width: 150 }])
  const chips = ((data.filters ?? []) as Json[]).map((f, i) => `<span class="filter-chip" data-index="${i}">${escapeHtml(f.label)}</span>`).join('')
  const body = `${renderHeader(data)}
${renderStats(data.stats)}
<div class="controls">
  <input type="search" id="searchInput" placeholder="検索">
  ${chips}
  <select id="groupSelect"></select>
  <span class="count" id="resultCount"></span>
</div>
<div class="table-wrap">
  <table id="dataTable">${head}<tbody id="tableBody"></tbody></table>
  <div class="empty-state" id="emptyState" style="display:none;">条件に一致する項目がありません</div>
</div>
<p class="table-hint">見出しをクリックすると並べ替え、見出しの右端をドラッグすると列幅を変えられます。</p>${vote === undefined ? '' : '\n<p class="vote-note" id="voteNote"></p>'}`
  return { body, css: ['common.css', 'table.css'], js: ['common.js', 'table.js'] }
}
