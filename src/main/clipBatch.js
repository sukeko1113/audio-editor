import { basename, dirname, extname, join } from 'path'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { probeDuration } from './peaks.js'
import { encodeToFormat } from './format.js'
import { parseList, formatHms, formatClock } from './clipParse.js'

/**
 * バッチ切り出し：リストに書かれた区間を、元ファイルから直接 MP3 として切り出す。
 *
 * 編集セッション（波形・版履歴）には触れず、ffprobe と ffmpeg だけで処理する。
 * 区間の切り出しは分割書き出しと同じ encodeToFormat（-ss を -i の前に置く高速シーク、
 * -t で長さ指定、音声ストリームのみ出力、コーデックは format.js の定義）を使う。
 * 3時間の上限（duration.js）は編集・結合のためのもので、ここでは適用しない。
 */

const OUTPUT_EXT = 'mp3'

// 長さは ffprobe のメタデータで、MP3 などでは実際より少しずれうる。
// ちょうど末尾までの指定を弾かないための許容(秒)。
const DURATION_TOLERANCE = 0.5

/**
 * リストを解釈し、ファイルの存在・長さまで確かめる（実行前の検証）。
 * @returns {Promise<{ entries: Array, errors: Array<{line:number,message:string}> }>}
 *   errors が空でなければ実行してはいけない。entries の各要素には duration が付く。
 */
export async function validateList(text) {
  const { entries, errors } = parseList(text)
  const durations = new Map() // 同じファイルが複数回出ても ffprobe は1回

  for (const entry of entries) {
    let isFile = false
    try {
      isFile = statSync(entry.path).isFile()
    } catch {
      /* 存在しない */
    }
    if (!isFile) {
      errors.push({ line: entry.line, message: `ファイルが見つかりません: ${entry.path}` })
      continue
    }

    if (!durations.has(entry.path)) {
      try {
        durations.set(entry.path, await probeDuration(entry.path))
      } catch (err) {
        durations.set(entry.path, null)
        errors.push({
          line: entry.line,
          message: `音声の長さを取得できません: ${entry.path}（${(err && err.message) || err}）`
        })
      }
    }
    const duration = durations.get(entry.path)
    if (duration === null) continue
    entry.duration = duration

    for (const r of entry.ranges) {
      if (r.end > duration + DURATION_TOLERANCE) {
        errors.push({
          line: r.line,
          message:
            `終了 ${formatClock(r.end)} がファイルの長さ ${formatClock(duration)} を超えています` +
            `（${basename(entry.path)}）`
        })
      }
    }
  }
  errors.sort((a, b) => a.line - b.line)
  return { entries, errors }
}

// 同名のファイルがあれば上書きせず、末尾に連番（_2, _3 …）を付けた名前にする
function uniquePath(folder, stem) {
  let candidate = join(folder, `${stem}.${OUTPUT_EXT}`)
  for (let n = 2; existsSync(candidate); n++) {
    candidate = join(folder, `${stem}_${n}.${OUTPUT_EXT}`)
  }
  return candidate
}

function buildLog(summary, results, finished) {
  const lines = [
    `バッチ切り出し ${finished ? '' : '（キャンセルで中断）'}`.trim(),
    `成功: ${summary.success} / 失敗: ${summary.failed}` +
      (summary.skipped ? ` / 未処理: ${summary.skipped}` : ''),
    ''
  ]
  if (summary.failures.length > 0) {
    lines.push('--- 失敗した区間 ---')
    for (const f of summary.failures) {
      lines.push(`行${f.line}: ${f.path}  ${f.range}  ${f.error}`)
    }
    lines.push('')
  }
  lines.push('--- 全区間 ---')
  for (const r of results) {
    lines.push(`${r.ok ? 'OK ' : 'NG '} 行${r.line}: ${r.path}  ${r.range}  ${r.ok ? r.output : r.error}`)
  }
  return lines.join('\r\n') + '\r\n'
}

/**
 * 検証済みの entries を、1ファイルずつ順番に処理する。
 * ffmpeg が失敗した区間は記録して次へ進む。cancel() が true を返したら、
 * 処理中の区間が終わった時点で止める。
 *
 * @param {Array} entries validateList が返したもの
 * @param {{ onProgress?: Function, isCancelled?: () => boolean, logDir: string }} options
 * @returns {Promise<{ success:number, failed:number, skipped:number, cancelled:boolean,
 *                     failures: Array, logPath: string|null, logError?: string }>}
 */
export async function runClipBatch(entries, { onProgress = () => {}, isCancelled = () => false, logDir }) {
  const results = []
  const failures = []
  let success = 0
  let failed = 0
  let cancelled = false
  const totalRanges = entries.reduce((n, e) => n + e.ranges.length, 0)

  outer: for (let fi = 0; fi < entries.length; fi++) {
    const entry = entries[fi]
    const stem = basename(entry.path, extname(entry.path))
    const folder = join(dirname(entry.path), stem)
    let folderError = null
    try {
      mkdirSync(folder, { recursive: true }) // 既にあれば中に追加する
    } catch (err) {
      folderError = `出力フォルダを作れません: ${(err && err.message) || err}`
    }

    for (let ri = 0; ri < entry.ranges.length; ri++) {
      if (isCancelled()) {
        cancelled = true
        break outer
      }
      const r = entry.ranges[ri]
      const rangeText = `${formatClock(r.start)} - ${formatClock(r.end)}`
      onProgress({
        file: fi + 1,
        fileTotal: entries.length,
        range: ri + 1,
        rangeTotal: entry.ranges.length,
        name: basename(entry.path)
      })

      const base = { line: r.line, path: entry.path, range: rangeText }
      if (folderError) {
        results.push({ ...base, ok: false, error: folderError })
        failures.push({ ...base, error: folderError })
        failed++
        continue
      }

      const serial = String(ri + 1).padStart(2, '0')
      const outPath = uniquePath(folder, `${serial}_${formatHms(r.start)}-${formatHms(r.end)}`)
      try {
        await encodeToFormat(entry.path, outPath, {
          start: r.start,
          duration: r.end - r.start,
          totalDuration: entry.duration
        })
        results.push({ ...base, ok: true, output: outPath })
        success++
      } catch (err) {
        try {
          rmSync(outPath, { force: true }) // 書きかけの壊れたファイルを残さない
        } catch {
          /* 無視 */
        }
        const error = (err && err.message) || String(err)
        results.push({ ...base, ok: false, error })
        failures.push({ ...base, error })
        failed++
      }
    }
  }

  const summary = { success, failed, skipped: totalRanges - success - failed, cancelled, failures }
  let logPath = null
  let logError
  try {
    logPath = join(logDir, 'batch-log.txt')
    // BOM 付き UTF-8：メモ帳でも文字化けしない
    writeFileSync(logPath, '﻿' + buildLog(summary, results, !cancelled), 'utf-8')
  } catch (err) {
    logPath = null
    logError = (err && err.message) || String(err)
  }
  return { ...summary, logPath, logError }
}
