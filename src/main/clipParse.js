/**
 * バッチ切り出しのリスト（テキスト）の解釈。ファイルシステムや ffmpeg には触れない純粋な処理。
 *
 *   @ C:\videos\講演01.mp4
 *   0:12:00 - 0:25:30
 *   3:40:00 - 3:55:00
 *
 * 「@」で始まる行が元ファイル、その下の行が区間「開始 - 終了」。
 * 空行と「#」で始まる行は無視する。
 */

/**
 * 時刻の文字列を秒に直す。h:mm:ss / mm:ss / 秒数（小数可）を受け付ける。
 * 書式が不正なら null。
 */
export function parseTime(text) {
  const s = String(text).trim()
  const parts = s.split(':')
  if (parts.length > 3) return null
  const nums = []
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim()
    // 最後（秒）だけ小数を許す。分・時は整数。
    const pattern = i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/
    if (!pattern.test(p)) return null
    nums.push(Number(p))
  }
  // 「分:秒」「時:分:秒」の分・秒は 60 未満（先頭の桁だけは上限なし：90:00 は 90 分）
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] >= 60) return null
  }
  return nums.reduce((acc, n) => acc * 60 + n, 0)
}

/**
 * リスト全体を解釈する。
 * @returns {{ entries: Array<{ path:string, line:number, ranges: Array<{start:number,end:number,line:number}> }>,
 *             errors: Array<{ line:number, message:string }> }}
 */
export function parseList(text) {
  const entries = []
  const errors = []
  let current = null

  const lines = String(text).replace(/^\ufeff/, '').split(/\r\n|\r|\n/)
  lines.forEach((raw, i) => {
    const line = i + 1
    const t = raw.trim()
    if (t === '' || t.startsWith('#')) return

    if (t.startsWith('@')) {
      // 前後の引用符（パスのコピー時に付くことがある）は外す
      const path = t.slice(1).trim().replace(/^"(.*)"$/, '$1')
      if (path === '') {
        errors.push({ line, message: '「@」のあとにファイルのパスがありません' })
        current = null
        return
      }
      current = { path, line, ranges: [] }
      entries.push(current)
      return
    }

    if (!current) {
      errors.push({ line, message: '区間の前に、元ファイルを「@ パス」で指定してください' })
      return
    }

    const m = /^(.+?)\s*-\s*(.+)$/.exec(t)
    if (!m) {
      errors.push({ line, message: `区間の書式が正しくありません: ${t}（例: 0:12:00 - 0:25:30）` })
      return
    }
    const start = parseTime(m[1])
    const end = parseTime(m[2])
    if (start === null || end === null) {
      errors.push({
        line,
        message: `時刻の書式が正しくありません: ${t}（h:mm:ss / mm:ss / 秒数）`
      })
      return
    }
    if (start >= end) {
      errors.push({ line, message: `開始が終了以降になっています: ${t}` })
      return
    }
    current.ranges.push({ start, end, line })
  })

  for (const entry of entries) {
    if (entry.ranges.length === 0) {
      errors.push({ line: entry.line, message: `区間がありません: ${entry.path}` })
    }
  }
  errors.sort((a, b) => a.line - b.line)
  return { entries, errors }
}

// 秒 → 'hhmmss'（ファイル名用。端数は切り捨て、時は最低2桁）
export function formatHms(sec) {
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const p = (n) => String(n).padStart(2, '0')
  return `${p(h)}${p(m)}${p(s)}`
}

// 秒 → 'h:mm:ss'（画面・ログ表示用）
export function formatClock(sec) {
  const hms = formatHms(sec)
  return `${Number(hms.slice(0, -4))}:${hms.slice(-4, -2)}:${hms.slice(-2)}`
}
