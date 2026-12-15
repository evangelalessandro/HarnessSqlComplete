import type { CellValue, CheckConstraintInfo, ColumnInfo, DatabaseSummary, ForeignKeyInfo, FunctionInfo, IndexInfo, ProcParamInfo, ProcedureInfo, TableCooccurrence, TableInfo, TableReportRow, TableUsage, TriggerInfo } from './types'

/**
 * Identificatore SQL: restituisce il nome senza parentesi quadre se è "sicuro"
 * (solo lettere/cifre/underscore, non inizia con una cifra, non è una parola riservata),
 * altrimenti lo racchiude tra [parentesi quadre].
 */
export function sqlIdent(name: string): string {
  // tabelle temporanee (#tmp, ##globale) e variabili tabella (@t): si scrivono SENZA parentesi quadre
  // (segnalazione utente: con "#" già digitato il suggerimento inseriva "[#tmpRows]")
  if (/^[@#]{1,2}[A-Za-z0-9_#]+$/.test(name)) return name
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !isSqlReserved(name)) return name
  return `[${name}]`
}

/** Restituisce il nome qualificato: schema.nome (senza parentesi se non necessarie; senza schema se dbo). */
export function qualified(schema: string, name: string): string {
  if (!schema || schema === 'dbo') return sqlIdent(name)
  return `${sqlIdent(schema)}.${sqlIdent(name)}`
}

/** Estrae i riferimenti a tabelle (FROM/JOIN/UPDATE/INTO) dal testo SQL prima del cursore (nomi in minuscolo). */
export function findTableRefs(text: string): string[] {
  // '#'/'@' ammessi: tabelle temporanee (#temp, ##globale) e variabili tabella (@t)
  const re = /\b(?:from|join|update|into|table)\s+((?:[@#][A-Za-z0-9_#]+|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*))?)/gi
  const refs = new Set<string>()
  for (const m of text.matchAll(re)) {
    const token = m[1].replace(/[\[\]\s]/g, '')
    const name = token.split('.').pop() ?? ''
    if (name) refs.add(name.toLowerCase())
  }
  return [...refs]
}

// ---------- Ranking per utilizzo reale nel database ----------

/**
 * Punteggio di utilizzo di una tabella: le FK in entrata pesano di più
 * (essere referenziati = essere "usati"), seguono le FK in uscita, le
 * dipendenze da viste/procedure/trigger e le righe (in scala logaritmica).
 */
export function usageScore(u: TableUsage | null | undefined): number {
  if (!u) return 0
  return u.fkIncoming * 2 + u.fkOutgoing + u.dependencyCount + Math.log10(Math.max(1, u.rowCount)) * 3
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace('.', ',') + 'M'
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace('.', ',') + 'k'
  return String(n)
}

/** Riepilogo leggibile dell'utilizzo, es. "12 ref. · 3 join · 5 dip. · 1,2k righe". */
export function usageDetail(u: TableUsage | null | undefined): string {
  if (!u) return ''
  const parts: string[] = []
  if (u.fkIncoming > 0) parts.push(`${u.fkIncoming} ref.`)
  if (u.fkOutgoing > 0) parts.push(`${u.fkOutgoing} join`)
  if (u.dependencyCount > 0) parts.push(`${u.dependencyCount} dip.`)
  if (u.rowCount > 0) parts.push(`${formatCount(u.rowCount)} righe`)
  return parts.join(' · ')
}

export interface JoinHint {
  fk: ForeignKeyInfo
  /** 'out' = la tabella candidata è il lato che referenzia; 'in' = è il lato referenziato. */
  direction: 'out' | 'in'
}

export interface RankedTable {
  table: TableInfo
  score: number
  hints: JoinHint[]
  /**
   * FREQUENZA D'USO NEL DATABASE: quante volte questa tabella compare in un JOIN del codice del
   * database (procedure, viste, funzioni) — somma delle co-occorrenze che la riguardano. Serve a
   * ordinare i suggerimenti di JOIN col drago (richiesta utente).
   */
  frequenzaJoin: number
  /** Percorso transitivo: tabella intermedia quando la candidata non è collegata direttamente (B4). */
  viaTable?: string
  /** Primo percorso con chiave condivisa (per compatibilità). */
  viaPath?: ViaPath
  /** Tutti i percorsi transitivi con chiave condivisa (uno per tabella del contesto raggiunta). */
  viaPaths?: ViaPath[]
}

/** Percorso transitivo A→M→C con chiave condivisa: candidato.col = tabella-contesto.col. */
export interface ViaPath {
  midTable: string
  ctxTable: string
  candColumn: string
  ctxColumn: string
}

/**
 * Ordina le tabelle per i suggerimenti di completamento:
 * 1) quelle collegate da FK alle tabelle già presenti nella query (boost forte),
 * 2) quelle raggiungibili in 2 hop (A→B→C) tramite un'altra tabella collegata (join transitivi),
 * 3) poi quelle che nei JOIN reali delle stored procedure compaiono insieme (co-occorrenza),
 * 4) infine tutte le altre in base al punteggio di utilizzo reale nel database.
 */
export function rankTablesForJoin(
  tables: TableInfo[],
  foreignKeys: ForeignKeyInfo[],
  contextTables: string[],
  cooccurrences: TableCooccurrence[] = [],
  historyBoost: (tableName: string) => number = () => 0,
): RankedTable[] {
  const ctx = new Set(contextTables.map(t => t.trim().toLowerCase()))
  // adiacenza tra tabelle (bidirezionale) dalle FK: per i join transitivi
  const adj = new Map<string, Set<string>>()
  for (const fk of foreignKeys) {
    const a = fk.table.toLowerCase()
    const b = fk.refTable.toLowerCase()
    if (!adj.has(a)) adj.set(a, new Set())
    if (!adj.has(b)) adj.set(b, new Set())
    adj.get(a)!.add(b)
    adj.get(b)!.add(a)
  }
  // tabella intermedia per chi è a distanza 2 dal contesto, con le colonne della
  // chiave condivisa (per proporre gli ON transitivi, es. GM_PIAZZOLA = BPZ_PIAZZOLA).
  // Si raccolgono TUTTI i percorsi: una candidata può raggiungere più tabelle del contesto.
  const viaMid = new Map<string, string>()
  const viaPaths = new Map<string, ViaPath[]>()
  const connects = (fk: ForeignKeyInfo, a: string, b: string) =>
    (fk.table.toLowerCase() === a && fk.refTable.toLowerCase() === b) ||
    (fk.table.toLowerCase() === b && fk.refTable.toLowerCase() === a)
  const midColumnOf = (fk: ForeignKeyInfo, mid: string) =>
    fk.table.toLowerCase() === mid ? fk.column : fk.refColumn
  for (const t of tables) {
    const name = t.name.toLowerCase()
    if (ctx.has(name)) continue
    for (const c of ctx) {
      if (adj.get(name)?.has(c)) continue // già collegata direttamente
      for (const mid of adj.get(name) ?? []) {
        if (!adj.get(mid)?.has(c)) continue
        const midName = tables.find(x => x.name.toLowerCase() === mid)?.name ?? mid
        if (!viaMid.has(name)) viaMid.set(name, midName)
        // chiave condivisa: candidato.col → M.col e C.col → M.col (stessa colonna intermedia)
        const candFk = foreignKeys.find(f => connects(f, name, mid))
        const ctxFk = foreignKeys.find(f => connects(f, c, mid))
        if (candFk && ctxFk && midColumnOf(candFk, mid).toLowerCase() === midColumnOf(ctxFk, mid).toLowerCase()) {
          const ctxName = tables.find(x => x.name.toLowerCase() === c)?.name ?? c
          const list = viaPaths.get(name) ?? []
          list.push({
            midTable: midName,
            ctxTable: ctxName,
            candColumn: candFk.table.toLowerCase() === name ? candFk.column : candFk.refColumn,
            ctxColumn: ctxFk.table.toLowerCase() === c ? ctxFk.column : ctxFk.refColumn,
          })
          viaPaths.set(name, list)
        }
      }
    }
  }

  return tables
    .filter(t => !ctx.has(t.name.toLowerCase()))
    .map(t => {
      const hints: JoinHint[] = []
      const name = t.name.toLowerCase()
      for (const fk of foreignKeys) {
        if (fk.table.toLowerCase() === name && ctx.has(fk.refTable.toLowerCase()))
          hints.push({ fk, direction: 'out' })
        else if (fk.refTable.toLowerCase() === name && ctx.has(fk.table.toLowerCase()))
          hints.push({ fk, direction: 'in' })
      }
      // co-occorrenza: quanto spesso questa tabella compare nei JOIN insieme alle tabelle del contesto
      let coScore = 0
      // totale delle co-occorrenze della tabella (tutti i JOIN del database, senza guardare il contesto)
      let coTotale = 0
      for (const co of cooccurrences) {
        const eA = co.tableA.toLowerCase() === name
        const eB = co.tableB.toLowerCase() === name
        if (!eA && !eB) continue
        coTotale += co.count
        if (ctx.has(co.tableA.toLowerCase()) || ctx.has(co.tableB.toLowerCase())) coScore += co.count
      }
      // Frequenza dei JOIN "trovata nel database": TOTALE dei JOIN in cui la tabella compare nel
      // codice (procedure/viste/funzioni), cioè la somma delle co-occorrenze che la riguardano.
      // Senza co-occorrenze si ripiega sulle dipendenze reali (quante routine la usano) più le FK
      // uscenti, così l'ordinamento non resta piatto su database piccoli.
      const frequenzaJoin = coTotale > 0
        ? coTotale
        : (t.usage?.dependencyCount ?? 0) + (t.usage?.fkOutgoing ?? 0)
      // join transitivo: raggiungibile tramite una tabella intermedia (peso minore delle FK dirette);
      // l'viaTable resta anche con FK dirette verso ALTRE tabelle del contesto (via specifica per tabella)
      const transitiva = viaMid.get(name)
      const paths = viaPaths.get(name) ?? []
      const transitiveScore = transitiva ? 400 : 0
      const histScore = historyBoost(t.name) * 300
      const score = hints.length * 1000 + transitiveScore + coScore + histScore + usageScore(t.usage)
      return { table: t, score, hints, frequenzaJoin, viaTable: transitiva, viaPath: paths[0], viaPaths: paths }
    })
    .sort((a, b) => b.score - a.score)
}

/**
 * Tabelle candidate per il completamento, in base alla posizione del cursore:
 * - `freshClause` (primo FROM/INTO/UPDATE/TABLE di una clausola o inizio statement):
 *   TUTTE le tabelle ordinate per utilizzo reale. Il contesto delle query precedenti
 *   NON deve nascondere tabelle che si vogliono riscrivere: es. dopo
 *   "select * from RUN_MISSIONI … if @@ROWCOUNT > 1 BEGIN select * from RUN_MI"
 *   deve riapparire RUN_MISSIONI tra i suggerimenti del nuovo FROM.
 * - altrimenti (JOIN e contesti generici): solo le tabelle collegabili al contesto
 *   (FK dirette, transitive, co-occorrenza) più le più usate.
 */
export function rankTablesForPosition(
  tables: TableInfo[],
  foreignKeys: ForeignKeyInfo[],
  contextTables: string[],
  freshClause: boolean,
  cooccurrences: TableCooccurrence[] = [],
  historyBoost: (tableName: string) => number = () => 0,
): RankedTable[] {
  return rankTablesForJoin(tables, foreignKeys, freshClause ? [] : contextTables, cooccurrences, historyBoost)
}

/** Testo leggibile di una cella per griglie e tooltip. */
export function cellText(v: CellValue): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'boolean') return String(v)
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** Numero massimo di colonne mostrate nell'anteprima hover (oltre → nota). */
const PREVIEW_MAX_COLUMNS = 10
/** Lunghezza massima di una cella nell'anteprima (oltre → troncata con …). */
const PREVIEW_MAX_CELL = 28

/**
 * Tabella markdown (GFM) dalle colonne/righe di un result set, per l'hover dell'editor.
 * Curata per la lettura: header in grassetto, valori lunghi troncati, NULL in corsivo,
 * colonne in eccesso nascoste (con nota) così l'anteprima non diventa un muro di testo.
 */
export function rowsToMarkdown(columns: string[], rows: CellValue[][], maxRows = 10): string {
  if (columns.length === 0) return ''
  const escape = (s: string) =>
    s.replace(/\|/g, '\\|').replace(/`/g, '\\`').replace(/\r?\n/g, ' ').replace(/\s{2,}/g, ' ').trim()
  const cell = (v: CellValue): string => {
    const t = cellText(v)
    if (t === 'NULL') return '*NULL*'
    const short = t.length > PREVIEW_MAX_CELL ? t.slice(0, PREVIEW_MAX_CELL - 1) + '…' : t
    return escape(short)
  }
  const shown = columns.slice(0, PREVIEW_MAX_COLUMNS)
  const header = `| ${shown.map(c => `**${escape(c)}**`).join(' | ')} |`
  const sep = `| ${shown.map(() => '---').join(' | ')} |`
  const body = rows
    .slice(0, maxRows)
    .map(row => `| ${shown.map((_, i) => cell(row[i])).join(' | ')} |`)
    .join('\n')
  const notes: string[] = []
  if (rows.length > maxRows) notes.push(`_… altre ${rows.length - maxRows} righe (prime ${maxRows})_`)
  if (columns.length > shown.length) notes.push(`_… e altre ${columns.length - shown.length} colonne_`)
  const notesText = notes.length > 0 ? `\n${notes.join(' ')}` : ''
  return `${header}\n${sep}${body ? `\n${body}` : ''}${notesText}`
}

// ---------- Parsing INSERT (completamento colonne + evidenziazione valori corrispondenti) ----------

export interface InsertSlot {
  /** Offset assoluti nel testo (inclusivo di start, esclusivo di end). */
  start: number
  end: number
  text: string
}

/** Tupla di valori (VALUES) o lista del SELECT: parens dell'insieme + slot. */
export interface InsertTuple {
  /** Offset della parentesi aperta (-1 per la forma INSERT...SELECT). */
  open: number
  /** Offset della parentesi chiusa (null se non ancora chiusa). */
  close: number | null
  slots: InsertSlot[]
}

export interface InsertContext {
  schema: string | null
  table: string
  colOpen: number
  colClose: number | null
  columnSlots: InsertSlot[]
  valueTuples: InsertTuple[]
}

/** Trova la parentesi chiusa corrispondente, ignorando stringhe, N'...' e identificatori [..]. */
function findMatchingParen(text: string, openIndex: number): number | null {
  let depth = 0
  let quote: string | null = null
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) {
        if (text[i + 1] === quote) {
          i += 1 // '' = apostrofo sfuggito
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '[') {
      quote = ']'
      continue
    }
    if (ch === ']') {
      quote = null
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return null
}

/** Divide un testo sulle virgole di primo livello (profondità 0, fuori da stringhe/bracket). */
function splitTopLevel(text: string): InsertSlot[] {
  const slots: InsertSlot[] = []
  let depth = 0
  let quote: string | null = null
  let slotStart = 0
  const pushSlot = (from: number, to: number) => {
    const raw = text.slice(from, to)
    const trimmed = raw.trim()
    if (trimmed.length === 0) {
      slots.push({ start: from, end: to, text: '' })
      return
    }
    const lead = raw.length - raw.trimStart().length
    slots.push({ start: from + lead, end: to - (raw.length - trimmed.length - lead), text: trimmed })
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) {
        if (text[i + 1] === quote) {
          i += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '[') {
      quote = ']'
      continue
    }
    if (ch === ']') {
      quote = null
      continue
    }
    if (ch === '(') {
      depth += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      continue
    }
    if (ch === ',' && depth === 0) {
      pushSlot(slotStart, i)
      slotStart = i + 1
    }
  }
  pushSlot(slotStart, text.length)
  return slots
}

/**
 * Analizza il contesto INSERT INTO attorno al cursore (ultimo INSERT nel testo):
 * tabella, lista colonne e tuple VALUES (con offset assoluti = relativi + base).
 */
export function parseInsertContext(text: string, base = 0): InsertContext | null {
  const re = /\bINSERT\s+INTO\s+((?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*))?)/gi
  let m: RegExpExecArray | null
  let last: RegExpExecArray | null = null
  while ((m = re.exec(text)) !== null) last = m
  if (!last) return null

  const tableEnd = last.index + last[0].length
  const parts = last[1].replace(/[\[\]\s]/g, '').split('.')
  const schema = parts.length > 1 ? parts[0] : null
  const table = parts[parts.length - 1]

  // VALUES/SELECT contano SOLO se compaiono DOPO il nome della tabella corrente:
  // in un batch ("BEGIN TRAN … INSERT INTO LOG (a) VALUES (1) … INSERT INTO
  // TIPI_EVENTI (TI…") un VALUES di un INSERT precedente non deve far scambiare
  // la '(' del secondo INSERT per una subquery (colOpen = -1 → niente colonne).
  const valuesIdx = text.indexOf('VALUES', tableEnd)
  const selectIdx = searchSelectKeyword(text, tableEnd)
  const firstParen = text.indexOf('(', tableEnd)
  let colOpen = -1
  let colClose: number | null = null
  // la parentesi è la lista colonne solo se precede VALUES/SELECT
  if (
    firstParen !== -1 &&
    (valuesIdx === -1 || firstParen < valuesIdx) &&
    (selectIdx === -1 || firstParen < selectIdx)
  ) {
    colOpen = firstParen
    colClose = findMatchingParen(text, firstParen)
  }

  const columnSlots: InsertSlot[] = []
  if (colOpen !== -1) {
    const innerEnd = colClose ?? text.length
    for (const s of splitTopLevel(text.slice(colOpen + 1, innerEnd))) {
      columnSlots.push({ start: colOpen + 1 + s.start + base, end: colOpen + 1 + s.end + base, text: s.text })
    }
  }

  const valueTuples: InsertTuple[] = []
  if (valuesIdx !== -1) {
    let i = valuesIdx + 'VALUES'.length
    while (i < text.length) {
      if (text[i] === '(') {
        const close = findMatchingParen(text, i)
        const end = close ?? text.length
        const slots = splitTopLevel(text.slice(i + 1, end)).map(s => ({
          start: i + 1 + s.start + base,
          end: i + 1 + s.end + base,
          text: s.text,
        }))
        valueTuples.push({ open: i + base, close: close === null ? null : close + base, slots })
        i = (close ?? end) + 1
      } else {
        i += 1
      }
    }
  } else if (selectIdx !== -1) {
    // INSERT ... SELECT: la lista del SELECT mappa posizionalmente sulle colonne
    const afterSelect = selectIdx + 'SELECT'.length
    const slots = splitTopLevel(text.slice(afterSelect)).map(s => ({
      start: afterSelect + s.start + base,
      end: afterSelect + s.end + base,
      text: s.text,
    }))
    valueTuples.push({ open: -1, close: -1, slots })
  }

  return {
    schema,
    table,
    colOpen: colOpen === -1 ? -1 : colOpen + base,
    colClose: colClose === null ? null : colClose + base,
    columnSlots,
    valueTuples,
  }
}

/** Trova l'istruzione INSERT INTO che contiene l'offset (fino al prossimo ';'). */
export function findInsertStatementAt(text: string, offset: number): { start: number; end: number } | null {
  const re = /\bINSERT\s+INTO\b/gi
  let m: RegExpExecArray | null
  let lastStart = -1
  while ((m = re.exec(text)) !== null) {
    if (m.index <= offset) lastStart = m.index
    else break
  }
  if (lastStart === -1) return null
  const semi = text.indexOf(';', lastStart)
  return { start: lastStart, end: semi === -1 ? text.length : semi }
}

/** Indice dello slot che contiene l'offset; altrimenti lo slot successivo (o l'ultimo). */
export function insertSlotIndexAt(slots: InsertSlot[], offset: number): number {
  for (let i = 0; i < slots.length; i++) {
    if (offset >= slots[i].start && offset <= slots[i].end) return i
  }
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].start > offset) return i
  }
  return slots.length - 1
}

/**
 * Campo "corrispondente" da evidenziare in un INSERT:
 * - cursore nella lista colonne → slot dello stesso indice nella prima tupla VALUES;
 * - cursore in una tupla VALUES → slot dello stesso indice nella lista colonne.
 * Restituisce il range assoluto da evidenziare, o null.
 */
export function insertCorrespondingTarget(text: string, cursorOffset: number): { start: number; end: number } | null {
  const stmt = findInsertStatementAt(text, cursorOffset)
  if (!stmt) return null
  const ctx = parseInsertContext(text.slice(stmt.start, stmt.end), stmt.start)
  if (!ctx) return null

  const inColumnList =
    ctx.colOpen !== -1 && cursorOffset >= ctx.colOpen && (ctx.colClose === null || cursorOffset <= ctx.colClose)
  if (inColumnList && ctx.columnSlots.length > 0) {
    const idx = insertSlotIndexAt(ctx.columnSlots, cursorOffset)
    const target = ctx.valueTuples[0]?.slots[idx]
    return target ? { start: target.start, end: target.end } : null
  }

  for (const tuple of ctx.valueTuples) {
    if (tuple.slots.length === 0) continue
    const tupleStart = tuple.slots[0].start
    const tupleEnd = tuple.slots[tuple.slots.length - 1].end
    if (cursorOffset >= tupleStart && cursorOffset <= tupleEnd) {
      const idx = insertSlotIndexAt(tuple.slots, cursorOffset)
      const target = ctx.columnSlots[idx]
      return target ? { start: target.start, end: target.end } : null
    }
  }

  return null
}

// ---------- MERGE e UPDATE: campo corrispondente ----------

/** Offset (assoluti) di una parola chiave a profondità 0, fuori da stringhe/commenti. */
function topLevelWordOffsets(sql: string, words: Set<string>): { word: string; at: number }[] {
  const found: { word: string; at: number }[] = []
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (quote) {
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          i += 1
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '[') {
      quote = ']'
      continue
    }
    if (ch === ']') {
      quote = null
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? sql.length : nl
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? sql.length : end + 1
      continue
    }
    if (ch === '(') {
      depth += 1
      continue
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth !== 0 || !/[A-Za-z_]/.test(ch)) continue
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))
    if (!m) continue
    const upper = m[0].toUpperCase()
    if (words.has(upper)) found.push({ word: upper, at: i })
    i += m[0].length - 1
  }
  return found
}

/** Prima occorrenza della parola (intera) a partire da un offset, -1 se assente. */
function searchWordFrom(text: string, word: string, from: number): number {
  const idx = text.slice(from).search(new RegExp(`\\b${word}\\b`, 'i'))
  return idx === -1 ? -1 : from + idx
}

/** Trova l'istruzione MERGE che contiene l'offset (dall'ultimo MERGE fino al ';'). */
export function findMergeStatementAt(text: string, offset: number): { start: number; end: number } | null {
  const re = /\bMERGE\b/gi
  let m: RegExpExecArray | null
  let last = -1
  while ((m = re.exec(text)) !== null) {
    if (m.index <= offset) last = m.index
    else break
  }
  if (last === -1) return null
  const semi = text.indexOf(';', last)
  const end = semi === -1 ? text.length : semi
  return offset <= end ? { start: last, end } : null
}

/** Coppie "sinistra = destra" di un intervallo (SET di un UPDATE, condizione di ON). */
function pairTargetsInRange(
  sql: string,
  from: number,
  to: number,
): { left: InsertSlot; right: InsertSlot }[] {
  const pairs: { left: InsertSlot; right: InsertSlot }[] = []
  const region = sql.slice(from, to)
  /** Cerca l'uguaglianza "a = b" dentro un pezzo e registra i due lati. */
  const addSegment = (segFrom: number, segTo: number) => {
    const segment = region.slice(segFrom, segTo)
    // "=" di uguaglianza/assegnazione (non <=, >=, <>, !=, += …)
    let eq = -1
    for (let k = 0; k < segment.length; k++) {
      if (segment[k] !== '=') continue
      const before = segment[k - 1] ?? ''
      const after = segment[k + 1] ?? ''
      if ('<>!=+-*/%'.includes(before) || after === '=') continue
      eq = k
      break
    }
    if (eq <= 0) return
    const leftRaw = segment.slice(0, eq)
    const rightRaw = segment.slice(eq + 1)
    const leftTrim = leftRaw.trim()
    const rightTrim = rightRaw.trim()
    if (!leftTrim || !rightTrim) return
    const leftLead = leftRaw.length - leftRaw.trimStart().length
    const rightLead = rightRaw.length - rightRaw.trimStart().length
    pairs.push({
      left: {
        start: from + segFrom + leftLead,
        end: from + segFrom + leftLead + leftTrim.length,
        text: leftTrim,
      },
      right: {
        start: from + segFrom + eq + 1 + rightLead,
        end: from + segFrom + eq + 1 + rightLead + rightTrim.length,
        text: rightTrim,
      },
    })
  }
  // le voci sono separate dalle virgole di primo livello; dentro una voce le condizioni da AND/OR
  for (const slot of splitTopLevel(region)) {
    if (!slot.text) continue
    const slotText = region.slice(slot.start, slot.end)
    const cuts: number[] = [0]
    for (const w of topLevelWordOffsets(slotText, new Set(['AND', 'OR']))) {
      cuts.push(w.at, w.at + w.word.length)
    }
    cuts.push(slotText.length)
    for (let i = 0; i + 1 < cuts.length; i += 2) addSegment(slot.start + cuts[i], slot.start + cuts[i + 1])
  }
  return pairs
}

/** Riquadro (offset assoluti) da evidenziare. */
export interface HighlightRange {
  start: number
  end: number
}

/** Se il cursore è dentro uno dei due lati della coppia, restituisce l'altro lato. */
function pairCounterpart(
  pairs: { left: InsertSlot; right: InsertSlot }[],
  cursor: number,
): HighlightRange | null {
  for (const p of pairs) {
    if (cursor >= p.left.start && cursor <= p.left.end) return { start: p.right.start, end: p.right.end }
    if (cursor >= p.right.start && cursor <= p.right.end) return { start: p.left.start, end: p.left.end }
  }
  return null
}

/**
 * MERGE INTO … USING (VALUES …) AS src (colonne) ON … WHEN MATCHED THEN UPDATE SET a = b, …
 * WHEN NOT MATCHED THEN INSERT (colonne) VALUES (valori): quale campo evidenziare quando il
 * cursore sta su un valore (o su un campo).
 *  - VALUES della USING / lista colonne di src → campo di pari indice (come un INSERT);
 *  - "INSERT (colonne) VALUES (valori)" del ramo NOT MATCHED → come un INSERT;
 *  - coppie "a = b" (SET del ramo MATCHED e condizione di ON) → l'altro lato della coppia.
 */
export function mergeCorrespondingTarget(text: string, cursorOffset: number): HighlightRange | null {
  const stmt = findMergeStatementAt(text, cursorOffset)
  if (!stmt) return null
  const sql = text.slice(stmt.start, stmt.end)
  const pos = cursorOffset - stmt.start
  const keys = new Set(['USING', 'ON', 'WHEN', 'UPDATE', 'SET', 'INSERT', 'VALUES'])
  const toks = topLevelWordOffsets(sql, keys)
  const first = (word: string, from = 0) => toks.find(t => t.word === word && t.at >= from)?.at ?? -1
  const usingAt = first('USING')
  if (usingAt === -1) return null
  const onAt = first('ON', usingAt)
  const whens = toks.filter(t => t.word === 'WHEN' && (onAt === -1 || t.at > onAt))
  const nextWhen = (from: number) => whens.find(w => w.at > from)?.at ?? sql.length

  const toAbs = (r: HighlightRange | null): HighlightRange | null =>
    r ? { start: r.start + stmt.start, end: r.end + stmt.start } : null

  // 1) USING (VALUES …) AS src (colonne)
  if (pos >= usingAt && (onAt === -1 || pos < onAt)) {
    const limit = onAt === -1 ? sql.length : onAt
    const regionFrom = usingAt
    const region = sql.slice(regionFrom, limit)
    const valuesRel = region.search(/\bVALUES\b/i)
    if (valuesRel === -1) return null
    // tuple di valori dopo VALUES (la USING può avvolgere tutto in una parentesi in più)
    const tuples: InsertTuple[] = []
    let i = valuesRel + 'VALUES'.length
    while (i < region.length) {
      if (region[i] === '(') {
        const close = findMatchingParen(region, i)
        const end = close ?? region.length
        tuples.push({
          open: i,
          close,
          slots: splitTopLevel(region.slice(i + 1, end)).map(s => ({
            start: i + 1 + s.start,
            end: i + 1 + s.end,
            text: s.text,
          })),
        })
        i = end + 1
        continue
      }
      if (region[i] === ',' || /\s/.test(region[i])) {
        i += 1
        continue
      }
      break // altra chiusura (es. la ")" della USING): fine dei valori
    }
    if (tuples.length === 0) return null
    // lista colonne di src: "AS alias (col, …)" dopo i valori
    const afterTuples = (tuples[tuples.length - 1].close ?? region.length - 1) + 1
    const asRel = searchWordFrom(region, 'AS', Math.max(0, afterTuples))
    if (asRel === -1) return null
    const openRel = region.indexOf('(', asRel)
    if (openRel === -1) return null
    const closeRel = findMatchingParen(region, openRel)
    const colSlots = splitTopLevel(region.slice(openRel + 1, closeRel ?? region.length)).map(s => ({
      start: regionFrom + openRel + 1 + s.start,
      end: regionFrom + openRel + 1 + s.end,
      text: s.text,
    }))
    if (colSlots.length === 0) return null
    const inCols = pos >= regionFrom + openRel && (closeRel === null || pos <= regionFrom + closeRel)
    if (inCols) {
      // ATTENZIONE agli offset: colSlots sono relativi allo statement, quindi va usata `pos`
      // (relativa) e non cursorOffset (assoluta). Con l'offset assoluto l'indice veniva
      // risolto male per ogni MERGE che non fosse la PRIMA del file (l'utente: "nella seconda
      // non funziona").
      const idx = insertSlotIndexAt(colSlots, pos)
      const target = tuples[0].slots[idx]
      return target
        ? toAbs({ start: regionFrom + target.start, end: regionFrom + target.end })
        : null
    }
    for (const tuple of tuples) {
      const tupleStart = regionFrom + tuple.open
      const tupleEnd = regionFrom + (tuple.close ?? region.length)
      if (pos < tupleStart || pos > tupleEnd) continue
      const slots = tuple.slots.map(s => ({ ...s, start: regionFrom + s.start, end: regionFrom + s.end }))
      const idx = insertSlotIndexAt(slots, pos)
      const target = colSlots[idx]
      return target ? toAbs({ start: target.start, end: target.end }) : null
    }
    return null
  }

  // 2) condizione di ON: coppie "tgt.col = src.col"
  if (onAt !== -1 && pos >= onAt && (whens.length === 0 || pos < whens[0].at)) {
    const limit = whens.length > 0 ? whens[0].at : sql.length
    // il confronto parte DOPO la parola ON (altrimenti finirebbe nel lato sinistro)
    return toAbs(pairCounterpart(pairTargetsInRange(sql, onAt + 'ON'.length, limit), pos))
  }

  // 3) rami WHEN …: SET dell'UPDATE (coppie) oppure INSERT … VALUES del NOT MATCHED
  for (const w of whens) {
    const limit = nextWhen(w.at)
    if (pos < w.at || pos > limit) continue
    const updateAt = first('UPDATE', w.at)
    const insertAt = first('INSERT', w.at)
    if (updateAt !== -1 && updateAt < limit && (insertAt === -1 || updateAt < insertAt)) {
      const setAt = first('SET', updateAt)
      if (setAt === -1 || setAt > limit) return null
      const pairs = pairTargetsInRange(sql, setAt + 'SET'.length, limit)
      return toAbs(pairCounterpart(pairs, pos))
    }
    if (insertAt !== -1 && insertAt < limit) {
      const openRel = sql.indexOf('(', insertAt)
      if (openRel === -1 || openRel > limit) return null
      const closeRel = findMatchingParen(sql, openRel)
      const colSlots = splitTopLevel(sql.slice(openRel + 1, closeRel ?? limit)).map(s => ({
        start: openRel + 1 + s.start,
        end: openRel + 1 + s.end,
        text: s.text,
      }))
      if (colSlots.length === 0) return null
      const valuesAt = first('VALUES', closeRel ?? insertAt)
      if (valuesAt === -1 || valuesAt > limit) return null
      const tupleOpen = sql.indexOf('(', valuesAt)
      if (tupleOpen === -1 || tupleOpen > limit) return null
      const tupleClose = findMatchingParen(sql, tupleOpen)
      const valSlots = splitTopLevel(sql.slice(tupleOpen + 1, tupleClose ?? limit)).map(s => ({
        start: tupleOpen + 1 + s.start,
        end: tupleOpen + 1 + s.end,
        text: s.text,
      }))
      if (valSlots.length === 0) return null
      const inCols = pos >= openRel && (closeRel === null || pos <= closeRel)
      if (inCols) {
        const idx = insertSlotIndexAt(colSlots, pos)
        const target = valSlots[idx]
        return target ? toAbs({ start: target.start, end: target.end }) : null
      }
      const inValues = pos >= tupleOpen && (tupleClose === null || pos <= tupleClose)
      if (inValues) {
        const idx = insertSlotIndexAt(valSlots, pos)
        const target = colSlots[idx]
        return target ? toAbs({ start: target.start, end: target.end }) : null
      }
      return null
    }
    return null
  }

  return null
}

/**
 * UPDATE … SET a = b, c = d …: cursore su un lato della coppia → si evidenzia l'altro
 * (colonna → espressione e viceversa). Null fuori dalla SET.
 */
export function updateCorrespondingTarget(text: string, cursorOffset: number): HighlightRange | null {
  const re = /\bUPDATE\b/gi
  let m: RegExpExecArray | null
  let last = -1
  while ((m = re.exec(text)) !== null) {
    if (m.index <= cursorOffset) last = m.index
    else break
  }
  if (last === -1) return null
  const semi = text.indexOf(';', last)
  const end = semi === -1 ? text.length : semi
  if (cursorOffset > end) return null
  const keys = new Set(['SET', 'FROM', 'WHERE', 'OUTPUT', 'OPTION'])
  const toks = topLevelWordOffsets(text.slice(last, end), keys)
  const setTok = toks.find(t => t.word === 'SET')
  if (!setTok) return null
  const after = toks.find(t => t.at > setTok.at)
  const limit = after ? last + after.at : end
  if (cursorOffset < last + setTok.at || cursorOffset > limit) return null
  const pairs = pairTargetsInRange(text, last + setTok.at + 'SET'.length, limit)
  return pairCounterpart(pairs, cursorOffset)
}

/**
 * Campo "corrispondente" da evidenziare, qualunque sia l'istruzione: MERGE (valori/colonne,
 * coppie di SET e di ON), INSERT (colonne ↔ valori), UPDATE (colonne ↔ espressioni della SET).
 */
export function pairHighlightTarget(text: string, cursorOffset: number): HighlightRange | null {
  /**
   * Solo INSERT / UPDATE / MERGE: sono le istruzioni in cui una colonna ha un "corrispondente" (la
   * colonna della lista ↔ il valore, la colonna della SET ↔ l'espressione).
   *
   * Nelle SELECT (comprese le assegnazioni "SELECT @var = colonna") non c'è nessuna coppia da
   * evidenziare: prima uscivano evidenziazioni sbagliate, a volte su più righe, perché il pairing
   * guardava anche gli statement precedenti (le store qui non hanno ";" a separarli).
   */
  /**
   * CONTESTO: la coppia da evidenziare esiste solo nelle istruzioni che assegnano valori a colonne —
   * INSERT (lista colonne ↔ valori/select-list), UPDATE (SET), MERGE (USING/SET/ON/rami).
   *
   * Fuori da lì non si evidenzia niente: nelle SELECT (comprese le assegnazioni "SELECT @var = colonna")
   * e negli EXEC non c'è nessuna coppia, e il pairing produceva evidenziazioni sbagliate anche su più
   * righe (segnalazione utente: riga 199, "parte dopo l'uguale").
   */
  const inizi = findSqlStatementStarts(text)
  const corrente = [...inizi].filter(s => s <= cursorOffset).pop() ?? 0
  const parola = /^\s*(?:;\s*)?(\w+)/.exec(text.slice(corrente))?.[1]?.toUpperCase() ?? ''
  let dml = ['INSERT', 'UPDATE', 'MERGE'].includes(parola)
  if (!dml && parola === 'SELECT') {
    // select-list di un INSERT … SELECT: la clausola INSERT sta subito prima di questa SELECT
    const prima = text.slice(Math.max(0, corrente - 4000), corrente)
    const m = /\bINSERT\b[^;]*$/i.exec(prima)
    dml =
      !!m &&
      /^\s*INSERT\b/i.test(m[0]) &&
      // una sola SELECT (quella dell'INSERT) e nessuna FROM già chiusa: siamo nella sua select-list
      !/\bSELECT\b/i.test(m[0].replace(/\bSELECT\b/i, '')) &&
      !/\bFROM\b/i.test(m[0])
  }
  if (!dml) return null
  // INSERT … SELECT: solo fra lista colonne e select-list (non in FROM/WHERE/JOIN, dove non c'è coppia)
  const selPrima = /\bSELECT\b/i.exec(text.slice(corrente))
  if (selPrima) {
    const from = /\bFROM\b/i.exec(text.slice(corrente + selPrima.index))
    if (from && cursorOffset > corrente + selPrima.index + from.index) return null
  }
  const grezzo =
    mergeCorrespondingTarget(text, cursorOffset) ??
    insertCorrespondingTarget(text, cursorOffset) ??
    updateCorrespondingTarget(text, cursorOffset)
  if (!grezzo) return null
  // niente evidenziazioni multi-riga: si taglia alla prima riga (e si tolgono gli spazi finali)
  const testo = text.slice(grezzo.start, grezzo.end)
  const aCapo = testo.indexOf('\n')
  if (aCapo === -1) return grezzo
  const primaRiga = testo.slice(0, aCapo)
  const ripulita = primaRiga.replace(/[\s,]+$/, '')
  return ripulita.length > 0
    ? { start: grezzo.start, end: grezzo.start + ripulita.length }
    : { start: grezzo.start, end: grezzo.start + (primaRiga.trimEnd().length || 1) }
}

// ---------- Valori di default per INSERT (aiuto sui VALUES) ----------

/** Valore di default SQL per un tipo di colonna (NULL se nullable). */
export function sqlDefaultForType(dataType: string, nullable: boolean): string {
  if (nullable) return 'NULL'
  const t = dataType.toLowerCase()
  if (t.includes('int') || t.includes('bit')) return '0'
  if (t.includes('decimal') || t.includes('numeric') || t.includes('money') || t.includes('float') || t.includes('real')) return '0'
  if (t.includes('char') || t.includes('text') || t.includes('sysname')) return "''"
  if (t.includes('datetime') || t.includes('date') || t.includes('time')) return 'GETDATE()'
  if (t.includes('uniqueidentifier')) return 'NEWID()'
  if (t.includes('binary') || t.includes('image')) return '0x'
  return 'NULL'
}

/** Elenco valori di default (uno per colonna), per lo snippet "tutti i valori". */
export function buildInsertValues(columns: ColumnInfo[]): string {
  return columns.map(c => sqlDefaultForType(c.dataType, c.isNullable)).join(', ')
}

/** Colonna corrispondente allo slot i-esimo della tupla (per la lista colonne o per posizione). */
export function columnForInsertSlot(
  ctx: InsertContext,
  table: TableInfo | null,
  slotIdx: number,
): ColumnInfo | null {
  const columns = table?.columns ?? []
  if (ctx.columnSlots.length > 0) {
    const slot = ctx.columnSlots[slotIdx]
    if (!slot) return columns[slotIdx] ?? null
    const name = slot.text.replace(/[\[\]\s]/g, '')
    return columns.find(c => c.name.toLowerCase() === name.toLowerCase()) ?? columns[slotIdx] ?? null
  }
  return columns[slotIdx] ?? null
}

/** Tupla di valori che contiene l'offset (o null). */
export function insertTupleAt(ctx: InsertContext, offset: number): InsertTuple | null {
  for (const tuple of ctx.valueTuples) {
    if (tuple.open >= 0) {
      if (offset >= tuple.open && (tuple.close === null || offset <= tuple.close)) return tuple
    } else if (tuple.slots.length > 0) {
      const start = tuple.slots[0].start
      const end = tuple.slots[tuple.slots.length - 1].end
      if (offset >= start && offset <= end) return tuple
    }
  }
  return null
}

/**
 * True se il cursore è dentro una tupla VALUES VERA ("… VALUES (…)"): esclude
 * INSERT … SELECT (dove le "tuple" non hanno parentesi) e le posizioni fuori dalla
 * tupla. Serve a non dirottare sulla logica dei valori il SELECT di un INSERT…SELECT.
 */
export function isInsideValuesTuple(ctx: InsertContext, offset: number): boolean {
  const tuple = insertTupleAt(ctx, offset)
  return tuple !== null && tuple.open >= 0
}

/** Range interno della tupla (dentro le parentesi) da sostituire con i valori di default. */
export function insertTupleInnerRange(tuple: InsertTuple): { start: number; end: number } {
  if (tuple.open >= 0) {
    const lastSlotEnd = tuple.slots[tuple.slots.length - 1]?.end ?? tuple.open + 1
    return { start: tuple.open + 1, end: tuple.close ?? lastSlotEnd }
  }
  // INSERT ... SELECT: sostituisce l'intera lista finora digitata
  if (tuple.slots.length === 0) return { start: -1, end: -1 }
  return { start: tuple.slots[0].start, end: tuple.slots[tuple.slots.length - 1].end }
}

// ---------- Generazione script (tasto destro) ----------

function columnTypeSql(c: ColumnInfo): string {
  const t = c.dataType.toLowerCase()
  const base = /^[a-z0-9_]+/.exec(t)?.[0] ?? t
  if (['nvarchar', 'nchar'].includes(base)) {
    return c.maxLength != null ? (c.maxLength === -1 ? 'nvarchar(max)' : `nvarchar(${Math.max(1, Math.floor(c.maxLength / 2))})`) : t
  }
  if (['varchar', 'char', 'varbinary', 'binary'].includes(base)) {
    return c.maxLength != null ? (c.maxLength === -1 ? `${base}(max)` : `${base}(${c.maxLength})`) : t
  }
  return t
}

/** Filegroup fra parentesi quadre, come fa SSMS: ON [SECONDARY]. */
export function nomeFilegroup(fg: string): string {
  return `[${fg.replace(/]/g, ']]')}]`
}

/**
 * Coda di un indice/vincolo per lo script CREATE, scritta come la attacca SSMS:
 *   )WITH (PAD_INDEX = OFF, STATISTICS_NORECOMPUTE = OFF, IGNORE_DUP_KEY = OFF,
 *          ALLOW_ROW_LOCKS = ON, ALLOW_PAGE_LOCKS = OFF, FILLFACTOR = 90,
 *          OPTIMIZE_FOR_SEQUENTIAL_KEY = OFF) ON [SECONDARY]
 * Le voci senza informazione (fill factor 0, filegroup sconosciuto) vengono omesse.
 * Il testo NON ha ritorni a capo: la parentesi di chiusura e "WITH" stanno sulla stessa riga.
 */
export function opzioniIndice(i: IndexInfo): string {
  const voci = [
    `PAD_INDEX = ${i.isPadded ? 'ON' : 'OFF'}`,
    `STATISTICS_NORECOMPUTE = ${i.statisticsNoRecompute ? 'ON' : 'OFF'}`,
    `IGNORE_DUP_KEY = ${i.ignoreDupKey ? 'ON' : 'OFF'}`,
    `ALLOW_ROW_LOCKS = ${i.allowRowLocks === false ? 'OFF' : 'ON'}`,
    `ALLOW_PAGE_LOCKS = ${i.allowPageLocks === false ? 'OFF' : 'ON'}`,
  ]
  if (i.fillFactor && i.fillFactor > 0) voci.push(`FILLFACTOR = ${i.fillFactor}`)
  voci.push(`OPTIMIZE_FOR_SEQUENTIAL_KEY = ${i.optimizeForSequentialKey ? 'ON' : 'OFF'}`)
  const filegroup = i.fileGroup ? ` ON ${nomeFilegroup(i.fileGroup)}` : ''
  return `WITH (${voci.join(', ')})${filegroup}`
}

/** Identificatore SEMPRE fra parentesi quadre: [dbo].[Tabella] — come gli script di SSMS. */
function qIdent(nome: string): string {
  return `[${nome.replace(/]/g, ']]')}]`
}

/**
 * True se l'indice è in realtà un VINCOLO: PRIMARY KEY oppure UNIQUE CONSTRAINT
 * (sys.indexes.is_unique_constraint). I vincoli stanno DENTRO la CREATE TABLE come CONSTRAINT, e
 * si cancellano con "ALTER TABLE … DROP CONSTRAINT" (SQL Server non accetta "DROP INDEX" su un
 * vincolo). Un UNIQUE INDEX "normale" invece è un indice: CREATE UNIQUE INDEX / DROP INDEX.
 * Se il backend non manda il dato (is_unique_constraint assente) si mantiene il comportamento
 * storico: una chiave UNIQUE viene trattata come vincolo.
 */
export function indiceVincolo(ix: IndexInfo): boolean {
  if (ix.isPrimaryKey) return true
  if (!ix.isUnique) return false
  return ix.isUniqueConstraint !== false
}

/**
 * Blocco di un vincolo di indice (PRIMARY KEY / UNIQUE) scritto come lo mette SSMS: colonne una
 * per riga con ASC/DESC e coda ")WITH (…) ON [filegroup]". Si usa DENTRO la CREATE TABLE
 * (preceduto da una virgola) e dopo "ALTER TABLE … ADD" per il vincolo da solo.
 */
export function bloccoVincoloIndice(i: IndexInfo, tipo: 'PRIMARY KEY' | 'UNIQUE'): string {
  const tipo0 = i.isClustered ? 'CLUSTERED' : 'NONCLUSTERED'
  const discendenti = new Set((i.descendingColumns ?? []).map(c => c.toLowerCase()))
  const colonne = (i.columns ?? [])
    .map(c => `\t${qIdent(c)} ${discendenti.has(c.toLowerCase()) ? 'DESC' : 'ASC'}`)
    .join(',\n')
  return ` CONSTRAINT ${qIdent(i.name)} ${tipo} ${tipo0} \n(\n${colonne}\n)${opzioniIndice(i)}`
}

/**
 * Script ALTER TABLE … ADD CONSTRAINT di un vincolo PRIMARY KEY / UNIQUE: serve a ricreare il
 * vincolo da solo (dalla treeview) e nei casi in cui si è appena cancellato con DROP CONSTRAINT.
 */
export function scriptAddConstraint(table: TableInfo, ix: IndexInfo): string {
  const tipo: 'PRIMARY KEY' | 'UNIQUE' = ix.isPrimaryKey ? 'PRIMARY KEY' : 'UNIQUE'
  const target = qualified(table.schema, table.name)
  return `ALTER TABLE ${target} ADD${bloccoVincoloIndice(ix, tipo)}\nGO\n`
}

/**
 * Script CREATE di un INDICE, stile SSMS "Script Index as → CREATE": colonne chiave una per riga
 * con ASC/DESC, colonne INCLUDE (copertura), filtro degli indici filtrati e opzioni/filegroup.
 * Richiesta utente: "metti nello script di generazione anche gli indici".
 */
export function scriptCreateIndex(table: TableInfo, ix: IndexInfo): string {
  const target = `${qIdent(table.schema)}.${qIdent(table.name)}`
  const tipo = ix.isUnique ? 'UNIQUE ' : ''
  const cluster = ix.isClustered ? 'CLUSTERED' : 'NONCLUSTERED'
  const discendenti = new Set((ix.descendingColumns ?? []).map(c => c.toLowerCase()))
  const chiave = (ix.columns ?? []).map(c => `\t${qIdent(c)} ${discendenti.has(c.toLowerCase()) ? 'DESC' : 'ASC'}`).join(',\n')
  const include = (ix.includedColumns ?? []).length > 0
    ? `\nINCLUDE (${(ix.includedColumns ?? []).map(qIdent).join(', ')})`
    : ''
  const filtro = ix.filterDefinition ? `\nWHERE ${ix.filterDefinition}` : ''
  return [
    `/****** Object:  Index ${qIdent(ix.name)} ******/`,
    `CREATE ${tipo}${cluster} INDEX ${qIdent(ix.name)} ON ${target}`,
    `(\n${chiave}\n)${include}${filtro}`,
    opzioniIndice(ix),
    'GO',
    '',
  ].join('\n')
}

/**
 * Script di CANCELLAZIONE di un indice: "DROP INDEX … ON …" per un indice vero,
 * "ALTER TABLE … DROP CONSTRAINT …" quando l'indice è un vincolo (PK / UNIQUE CONSTRAINT).
 * Richiesta utente: "metti nello script di cancellazione anche gli indici e i constraint".
 */
export function scriptDropIndex(table: TableInfo, ix: IndexInfo): string {
  const target = qualified(table.schema, table.name)
  if (indiceVincolo(ix)) return scriptDropConstraint(table.schema, table.name, ix.name)
  return `DROP INDEX ${sqlIdent(ix.name)} ON ${target};\n`
}

/** Script di cancellazione di un vincolo (PRIMARY KEY, UNIQUE, CHECK, FOREIGN KEY, DEFAULT). */
export function scriptDropConstraint(schema: string, tableName: string, name: string): string {
  return `ALTER TABLE ${qualified(schema, tableName)} DROP CONSTRAINT ${sqlIdent(name)};\n`
}

/**
 * Script per (ri)creare una CHIAVE ESTERNA, nello stesso stile con cui scriptCreateTable la
 * emette: "WITH CHECK ADD CONSTRAINT … FOREIGN KEY(…) REFERENCES …" + "CHECK CONSTRAINT …".
 */
export function scriptForeignKey(
  schema: string,
  tableName: string,
  name: string,
  righeFk: ForeignKeyInfo[],
): string {
  if (righeFk.length === 0) return ''
  const target = qualified(schema, tableName)
  const locali = righeFk.map(r => qIdent(r.column)).join(', ')
  const riferite = righeFk.map(r => qIdent(r.refColumn)).join(', ')
  const ref = `${qIdent(righeFk[0].refSchema)}.${qIdent(righeFk[0].refTable)}`
  return [
    `-- Chiave esterna ${name} su ${target}`,
    `ALTER TABLE ${target}  WITH CHECK ADD  CONSTRAINT ${qIdent(name)} FOREIGN KEY(${locali})`,
    `REFERENCES ${ref} (${riferite})`,
    'GO',
    `ALTER TABLE ${target} CHECK CONSTRAINT ${qIdent(name)}`,
    'GO',
    '',
  ].join('\n')
}

/**
 * Script CREATE TABLE generato dai metadati, scritto come lo scrive SSMS ("Script tabella →
 * CREATE"): banner, SET ANSI_NULLS/QUOTED_IDENTIFIER, CREATE TABLE con gli identificatori fra
 * parentesi quadre, PRIMARY KEY/UNIQUE con le opzioni dell'indice e il filegroup, DEFAULT, CHECK e
 * chiavi esterne come ALTER TABLE separati, indici NON di vincolo come CREATE INDEX, proprietà
 * estese e trigger in coda.
 * Richiesta utente: "lo script di creazione di una tabella deve riportare anche proprietà estese,
 * trigger, constraint, primary key, ecc…" e "fallo identico a SSMS".
 * `extra` porta i vincoli del sommario (CHECK e FK stanno in elenchi a parte, con la tabella e lo
 * schema di appartenenza); `database` è il database attivo, che SSMS cita con un USE in testa.
 * I trigger arrivano con il CORPO letto da sys.sql_modules: senza definizione si elencano solo i
 * nomi, per non inventare SQL.
 */
export function scriptCreateTable(
  table: TableInfo,
  extra: { checks?: CheckConstraintInfo[] | null; foreignKeys?: ForeignKeyInfo[] | null; triggers?: TriggerInfo[] | null } = {},
  database?: string | null,
): string {
  /** Identificatore SEMPRE fra parentesi quadre, come lo script di SSMS: [dbo].[Tabella]. */
  const q = (nome: string) => `[${nome.replace(/]/g, ']]')}]`
  const target = `${q(table.schema)}.${q(table.name)}`
  /** Tipo di dato con il nome fra parentesi quadre: [nvarchar](10), [decimal](15, 0). */
  const tipoBracket = (c: ColumnInfo): string => {
    const t = columnTypeSql(c)
    const i = t.indexOf('(')
    return i === -1 ? q(t) : `${q(t.slice(0, i))}${t.slice(i)}`
  }
  const defs: string[] = (table.columns ?? []).map(c => {
    // colonna CALCOLATA: nel database di origine è un'espressione, non un tipo
    if (c.isComputed && c.computedDefinition) return `\t${q(c.name)} AS ${c.computedDefinition}`
    const parti = [`\t${q(c.name)}`, tipoBracket(c)]
    if (c.isIdentity) parti.push('IDENTITY(1,1)')
    parti.push(c.isNullable ? 'NULL' : 'NOT NULL')
    return parti.join(' ')
  })

  const indici = table.indexes ?? []
  const pk = indici.find(i => i.isPrimaryKey)
  const vincoli: string[] = []
  if (pk && (pk.columns ?? []).length > 0) vincoli.push(bloccoVincoloIndice(pk, 'PRIMARY KEY'))
  for (const uq of indici.filter(i => !i.isPrimaryKey && indiceVincolo(i) && (i.columns ?? []).length > 0)) {
    vincoli.push(bloccoVincoloIndice(uq, 'UNIQUE'))
  }

  const fgTabella = (indici.find(i => i.isPrimaryKey) ?? indici[0])?.fileGroup
  // TABELLA: filegroup dei dati e, se la tabella ha colonne LOB, TEXTIMAGE_ON [filegroup LOB]
  // (è quello che scrive SSMS: ") ON [SECONDARY] TEXTIMAGE_ON [SECONDARY]")
  const codaTabella =
    `${fgTabella ? ` ON ${nomeFilegroup(fgTabella)}` : ''}` +
    `${table.lobFileGroup ? ` TEXTIMAGE_ON ${nomeFilegroup(table.lobFileGroup)}` : ''}`
  // Come SSMS: fra un batch e l'altro NON c'è nessuna riga vuota, e i vincoli che non stanno
  // dentro la CREATE TABLE (DEFAULT, CHECK, chiavi esterne) arrivano subito dopo con il loro GO.
  const righe: string[] = [
    // SSMS apre lo script con USE [database]: la tab può girare su qualunque connessione
    ...(database && database.trim() !== '' ? [`USE ${q(database)}`, 'GO'] : []),
    `/****** Object:  Table ${target} ******/`,
    'SET ANSI_NULLS ON',
    'GO',
    'SET QUOTED_IDENTIFIER ON',
    'GO',
    `CREATE TABLE ${target}(`,
    [...defs, ...vincoli].join(',\n'),
    `)${codaTabella}`,
    'GO',
  ]

  // DEFAULT: SSMS li aggiunge con un ALTER TABLE per vincolo (due spazi dopo ADD, come SSMS)
  for (const c of table.columns ?? []) {
    if (c.isComputed || !c.defaultDefinition) continue
    const nome = c.defaultName ? `CONSTRAINT ${q(c.defaultName)}  ` : ''
    righe.push(`ALTER TABLE ${target} ADD  ${nome}DEFAULT ${c.defaultDefinition} FOR ${q(c.name)}`, 'GO')
  }

  // CHECK: "WITH CHECK ADD" e poi "CHECK CONSTRAINT" (due batch, come SSMS). Un vincolo
  // DISABILITATO nel database di origine resta disabilitato anche nello script (NOCHECK), perché
  // lo script deve rispecchiare il database così com'è.
  for (const c of (extra.checks ?? []).filter(x => x.schema === table.schema && x.tableName === table.name)) {
    const verifica = c.isDisabled ? 'NOCHECK' : 'CHECK'
    righe.push(
      `ALTER TABLE ${target}  WITH ${verifica} ADD  CONSTRAINT ${q(c.name)} CHECK  (${c.definition})`,
      'GO',
      `ALTER TABLE ${target} ${verifica} CONSTRAINT ${q(c.name)}`,
      'GO',
    )
  }

  // CHIAVI ESTERNE uscenti (composite raggruppate per nome): stesso schema dei CHECK
  const fk = (extra.foreignKeys ?? []).filter(f => f.schema === table.schema && f.table === table.name)
  const perNome = new Map<string, ForeignKeyInfo[]>()
  for (const f of fk) {
    const gruppo = perNome.get(f.name) ?? []
    gruppo.push(f)
    perNome.set(f.name, gruppo)
  }
  for (const [nome, gruppo] of perNome) {
    const locali = gruppo.map(r => q(r.column)).join(', ')
    const riferite = gruppo.map(r => q(r.refColumn)).join(', ')
    const ref = `${q(gruppo[0].refSchema)}.${q(gruppo[0].refTable)}`
    righe.push(
      `ALTER TABLE ${target}  WITH CHECK ADD  CONSTRAINT ${q(nome)} FOREIGN KEY(${locali})`,
      `REFERENCES ${ref} (${riferite})`,
      'GO',
      `ALTER TABLE ${target} CHECK CONSTRAINT ${q(nome)}`,
      'GO',
    )
  }

  // INDICI che NON sono vincoli (né PRIMARY KEY né UNIQUE CONSTRAINT): nello script di SSMS
  // arrivano come CREATE INDEX separati dopo i vincoli. Senza questo pezzo gli indici "normali"
  // (compresi gli UNIQUE INDEX e le colonne INCLUDE) sparivano dallo script di creazione.
  for (const ix of indici.filter(i => !indiceVincolo(i) && (i.columns ?? []).length > 0)) {
    righe.push(...scriptCreateIndex(table, ix).trimEnd().split('\n'), 'GO')
  }

  // PROPRIETÀ ESTESE: una sola riga per proprietà, scritta come fa SSMS:
  //   EXEC sys.sp_addextendedproperty @name=N'MS_Description', @value=N'testo' ,
  //     @level0type=N'SCHEMA',@level0name=N'dbo', @level1type=N'TABLE',@level1name=N'T'
  const apici = (s: string) => `N'${s.replace(/'/g, "''")}'`
  const propRiga = (nome: string, valore: string, colonna?: string): string =>
    `EXEC sys.sp_addextendedproperty @name=${apici(nome)}, @value=${apici(valore)} , ` +
    `@level0type=N'SCHEMA',@level0name=${apici(table.schema)}, @level1type=N'TABLE',@level1name=${apici(table.name)}` +
    (colonna ? `, @level2type=N'COLUMN',@level2name=${apici(colonna)}` : '')
  for (const p of (table.extendedProperties ?? []).filter(x => x.value && x.value.trim() !== '')) {
    righe.push(propRiga(p.name, p.value), 'GO')
  }
  for (const c of table.columns ?? []) {
    for (const p of (c.extendedProperties ?? []).filter(x => x.value && x.value.trim() !== '')) {
      righe.push(propRiga(p.name, p.value, c.name), 'GO')
    }
  }

  // TRIGGER: con la definizione nel sommario si emette il CREATE TRIGGER così com'è nel database
  // di origine; se la definizione non c'è, si elencano i nomi (niente SQL inventato).
  const trigger = (extra.triggers ?? []).filter(t => t.schema === table.schema && t.tableName === table.name)
  const conCorpo = trigger.filter(t => t.definition && t.definition.trim() !== '')
  const senzaCorpo = trigger.filter(t => !t.definition || t.definition.trim() === '')
  if (senzaCorpo.length > 0) {
    righe.push('-- TRIGGER della tabella (apri ciascuno con "Apri definizione" per il corpo):')
    for (const t of senzaCorpo) righe.push(`--   ${qualified(t.schema, t.name)}`)
  }
  for (const t of conCorpo) {
    righe.push(`-- Trigger ${qualified(t.schema, t.name)}`, t.definition!.replace(/\r\n/g, '\n').trim(), 'GO')
  }

  return righe.join('\n') + '\n'
}

/** Script ALTER TABLE ... ADD CONSTRAINT ... CHECK: per vedere/modificare un vincolo CHECK esistente. */
export function scriptCheckConstraint(
  schema: string,
  tableName: string,
  name: string,
  definition: string,
  isDisabled = false,
): string {
  const target = qualified(schema, tableName)
  const lines = [
    `-- Vincolo CHECK "${name}" su ${target}`,
    `-- Testo originale: CHECK (${definition})`,
  ]
  if (isDisabled) {
    lines.push(
      '-- ⚠ il vincolo è DISABILITATO nel database (dati esistenti non verificati)',
      `-- per riabilitarlo: ALTER TABLE ${target} WITH CHECK CHECK CONSTRAINT ${sqlIdent(name)};`,
    )
  }
  lines.push(`ALTER TABLE ${target} WITH CHECK ADD CONSTRAINT ${sqlIdent(name)} CHECK (${definition});`)
  return lines.join('\n') + '\n'
}

/**
 * Script MERGE generato: chiave = colonne della PRIMARY KEY (anche composita), altrimenti la
 * colonna IDENTITY, altrimenti la prima. I campi chiave NON entrano nell'UPDATE SET (sono già
 * uguali per la condizione ON, e le identity/calcolate non si aggiornano).
 */
export function scriptMergeTable(table: TableInfo): string {
  const cols = table.columns ?? []
  const pkCols = (table.indexes ?? [])
    .filter(i => i.isPrimaryKey)
    .flatMap(i => i.columns ?? [])
    .filter(c => cols.some(x => x.name.toLowerCase() === c.toLowerCase()))
  const chiave = pkCols.length > 0
    ? pkCols
    : [cols.find(c => c.isIdentity)?.name ?? cols[0]?.name ?? ''].filter(Boolean)
  const chiavi = new Set(chiave.map(c => c.toLowerCase()))
  const target = qualified(table.schema, table.name)
  const colList = cols.map(c => sqlIdent(c.name)).join(', ')
  const srcCols = cols.map(c => `${sqlDefaultForType(c.dataType, false)} AS ${sqlIdent(c.name)}`).join(', ')
  const updateSet = cols
    .filter(c => !chiavi.has(c.name.toLowerCase()))
    .map(c => `    ${sqlIdent(c.name)} = src.${sqlIdent(c.name)}`)
    .join(',\n')
  const on = chiave.map(c => `tgt.${sqlIdent(c)} = src.${sqlIdent(c)}`).join(' AND\n    ')
  const righe = [
    `MERGE INTO ${target} AS tgt`,
    `USING (SELECT ${srcCols}) AS src`,
    `ON ${on}`,
  ]
  if (updateSet) {
    righe.push('WHEN MATCHED THEN UPDATE SET', updateSet)
  } else {
    righe.push('-- chiave = tutte le colonne: nulla da aggiornare, si inserisce soltanto')
  }
  righe.push(
    `WHEN NOT MATCHED THEN INSERT (${colList})`,
    `VALUES (${cols.map(c => `src.${sqlIdent(c.name)}`).join(', ')});`,
  )
  return righe.join('\n')
}

/**
 * Script EXEC di una stored procedure.
 *  - IN → @nome = valore (default se noto);
 *  - OUTPUT → si DICHIARA la variabile con il tipo del parametro e la si passa con OUTPUT:
 *      DECLARE @totale DECIMAL(15, 0);
 *      EXEC dbo.Proc @p = 0, @totale = @totale OUTPUT;
 *    Prima usciva "@totale OUTPUT" senza variabile: SQL Server rispondeva "Must declare the scalar
 *    variable @totale" (richiesta utente: "se ci sono dei parametri di output puoi dichiarare anche la
 *    variabile e passargliela?").
 */
export function scriptExecProcedure(proc: ProcedureInfo): string {
  const params = proc.parameters ?? []
  const args = params
    .map(p => {
      if (p.mode === 'OUTPUT') return `@${p.name} = @${p.name} OUTPUT`
      const def = p.defaultValue
      return `@${p.name} = ${def !== undefined && def !== null && def !== '' ? def : ''}`
    })
    .join(', ')
  const decl = outputParamDeclarations(params)
  const testa = decl ? decl + '\n' : ''
  return `${testa}EXEC ${qualified(proc.schema, proc.name)} ${args};\n`
}

/** Millisecondi rimanenti perché una durata minima sia rispettata (0 se già superata).
 *  Usata per l'animazione di connessione: resta visibile almeno minMs anche con server rapidi. */
export function remainingMinDelay(startedAt: number, minMs: number): number {
  return Math.max(0, minMs - (Date.now() - startedAt))
}

/** Livello del drago dopo una query eseguita: cresce di 1 fino a 100 (poi resta 100). */
export function nextDragonLevel(current: number): number {
  return Math.min(100, Math.max(0, current) + 1)
}

/** Comando magico dentro un PRINT: 'drago' evoca il drago, 'fuoco' la fiammata. */
export function detectPrintMagic(sql: string): 'drago' | 'fuoco' | null {
  const re = /\bprint\s+N?\s*['"]([^'"]*)['"]/gi
  let fuoco: 'fuoco' | null = null
  for (const m of sql.matchAll(re)) {
    const payload = (m[1] ?? '').toLowerCase()
    if (/\b(drago|dragon)\b/.test(payload)) return 'drago'
    if (/\b(fuoco|fire|fiamma)\b/.test(payload)) fuoco = 'fuoco'
  }
  return fuoco
}

/** True se l'offset è DENTRO un commento (di riga o a blocco), rispettando stringhe,
 *  identificatori tra [] e stringhe tra "". Un solo costrutto "sballato" in un file lungo
 *  (es. un apostrofo dentro [un'identificatore]) faceva credere di essere dentro un
 *  commento → il provider restituiva lista vuota ("No suggestions."). */
/**
 * L'offset cade DENTRO una stringa ('…' o "…")? In quel caso l'intellisense non deve proporre nulla:
 * si sta scrivendo un VALORE, non codice (segnalazione utente: "propone cose senza senso al momento
 * sbagliato" — dentro 'E uscivano funzioni come NEWID/RAND).
 *
 * Usa la stessa scansione di isTextOffsetInComment (parentesi quadre = identificatori, '' = escape).
 */
export function isTextOffsetInString(text: string, offset: number): boolean {
  let i = 0
  let block = false
  let quote: string | null = null
  const n = Math.min(offset, text.length)
  while (i < n) {
    const c = text[i]
    const nx = i + 1 < text.length ? text[i + 1] : ''
    if (block) {
      if (c === '*' && nx === '/') {
        block = false
        i += 2
        continue
      }
      i++
      continue
    }
    if (quote) {
      if (c === quote) {
        if (nx === quote) {
          i += 2
          continue
        }
        quote = null
      }
      i++
      continue
    }
    if (c === '[') {
      const end = text.indexOf(']', i + 1)
      i = end === -1 ? i + 1 : end + 1
      continue
    }
    if (c === '-' && nx === '-') {
      const eol = text.indexOf('\n', i)
      if (eol === -1 || eol >= n) break
      i = eol + 1
      continue
    }
    if (c === '/' && nx === '*') {
      block = true
      i += 2
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      i++
      continue
    }
    i++
  }
  return quote !== null
}

export function isTextOffsetInComment(text: string, offset: number): boolean {
  let i = 0
  let lineComment = false
  let block = false
  let quote: string | null = null
  const n = Math.min(offset, text.length)
  while (i < n) {
    const c = text[i]
    const nx = i + 1 < text.length ? text[i + 1] : ''
    if (block) {
      if (c === '*' && nx === '/') {
        block = false
        i += 2
        continue
      }
      i++
      continue
    }
    if (quote) {
      if (c === quote) {
        if (nx === quote) {
          i += 2
          continue
        }
        quote = null
      }
      i++
      continue
    }
    // identificatore tra parentesi quadre: [Quantita'] NON apre una stringa
    if (c === '[') {
      const end = text.indexOf(']', i + 1)
      i = end === -1 ? i + 1 : end + 1
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      i++
      continue
    }
    if (c === '-' && nx === '-') {
      lineComment = true
      const eol = text.indexOf('\n', i)
      if (eol === -1 || eol >= n) break
      i = eol + 1
      lineComment = false
      continue
    }
    if (c === '/' && nx === '*') {
      block = true
      i += 2
      continue
    }
    i++
  }
  return lineComment || block
}

// ---------- Report utilizzo tabelle (ordinamento) ----------

export type TableReportSortKey =
  | 'name'
  | 'rowCount'
  | 'reservedKb'
  | 'usedKb'
  | 'dataKb'
  | 'indexKb'
  | 'unusedKb'
  | 'indexCount'
  | 'reads'
  | 'writes'
  | 'lastRead'
  | 'lastWrite'
  | 'createDate'

export type SortDir = 'asc' | 'desc'

/** Confronto di una riga del report per la colonna scelta (numeri e date in modo naturale). */
export function compareTableReport(
  a: TableReportRow,
  b: TableReportRow,
  key: TableReportSortKey,
): number {
  const av = a[key]
  const bv = b[key]
  if (typeof av === 'number' && typeof bv === 'number') return av - bv
  if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv)
  if (av == null && bv == null) return 0
  if (av == null) return 1 // i null vanno in fondo (asc)
  if (bv == null) return -1
  return String(av).localeCompare(String(bv))
}

/** Ordinamento stabile del report per la colonna selezionata. */
export function sortTableReport(
  rows: TableReportRow[],
  key: TableReportSortKey,
  dir: SortDir,
): TableReportRow[] {
  const mult = dir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => compareTableReport(a, b, key) * mult)
}

/** KB → MB/GB con una cifra decimale (come nel report tabelle). */
export function fmtKb(kb: number): string {
  if (kb >= 1 << 20) return `${(kb / (1 << 20)).toFixed(1)} GB`
  if (kb >= 1 << 10) return `${(kb / (1 << 10)).toFixed(1)} MB`
  return `${kb} KB`
}

/** Numero con i separatori italiani (1.234). */
export function fmtNum(n: number): string {
  return n.toLocaleString('it-IT')
}

/**
 * Le N tabelle PIÙ PESANTI del report (spazio riservato su disco), dalla più grande: serve
 * all'istogramma del report tabelle. A parità di spazio si ordina per nome, così l'istogramma
 * non "salta" fra un caricamento e l'altro.
 */
export function topTablesBySize(rows: TableReportRow[], n = 20): TableReportRow[] {
  return [...rows]
    .filter(r => r.reservedKb > 0)
    .sort(
      (a, b) =>
        b.reservedKb - a.reservedKb ||
        `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`),
    )
    .slice(0, Math.max(0, n))
}

/**
 * Righe del report che corrispondono al filtro per nome ("Filtra per nome…"): si cerca in
 * "schema.nome". Serve sia all'elenco sia all'ISTOGRAMMA, che deve mostrare solo le tabelle
 * filtrate (richiesta utente: il grafico deve filtrare con la ricerca).
 */
export function filtraTabelleReport(rows: TableReportRow[], filtro: string): TableReportRow[] {
  const f = filtro.trim().toLowerCase()
  if (!f) return rows
  return rows.filter(r => `${r.schema}.${r.name}`.toLowerCase().includes(f))
}

/**
 * Script per SVUOTARE il contenuto delle tabelle selezionate nel report tabelle (richiesta utente:
 * "la possibilità di selezionarle e fare una delete del contenuto, attraverso script generato che
 * apre nuova tab"): un DELETE FROM per tabella, preceduto dall'elenco di quello che si cancella.
 * Non si usa TRUNCATE perché il DELETE passa dai trigger e dalle chiavi esterne, come ci si
 * aspetta da uno script che "svuota" delle tabelle in produzione.
 */
export function scriptDeleteTablesContent(
  rows: { schema: string; name: string; rowCount?: number; dataKb?: number; reservedKb?: number }[],
): string {
  if (rows.length === 0) return ''
  // Sempre [schema].[tabella]: è uno script che CANCELLA dati, il nome non deve dipendere dallo
  // schema di default della connessione.
  const nome = (r: { schema: string; name: string }) =>
    `[${r.schema.replace(/]/g, ']]')}].[${r.name.replace(/]/g, ']]')}]`
  const elenco = rows.map(
    r =>
      `   ${nome(r)}  ${fmtNum(r.rowCount ?? 0)} righe` +
      `${r.dataKb != null ? ` · ${fmtKb(r.dataKb)} di dati` : ''}` +
      `${r.reservedKb != null ? ` · ${fmtKb(r.reservedKb)} su disco` : ''}`,
  )
  return (
    `/* Svuota il contenuto di ${rows.length} tabell${rows.length === 1 ? 'a' : 'e'}:\n` +
    `${elenco.join('\n')}\n\n` +
    `   ATTENZIONE: i dati vengono eliminati e non si possono recuperare.\n` +
    `   Se una tabella ha chiavi esterne entranti il DELETE può fallire: svuota prima le figlie\n` +
    `   oppure usa TRUNCATE TABLE (non passa dai trigger e non è permesso con FK entranti). */\n` +
    rows.map(r => `DELETE FROM ${nome(r)};`).join('\n') +
    '\n'
  )
}

// ---------- Script "as" stile SSMS (tasto destro) ----------

export type ScriptableKind = 'table' | 'view' | 'procedure' | 'function' | 'trigger'

/** Colonna chiave di una tabella: la prima IDENTITY, altrimenti la prima colonna. */
export function scriptKeyColumn(table: TableInfo): ColumnInfo | null {
  const cols = table.columns ?? []
  return cols.find(c => c.isIdentity) ?? cols[0] ?? null
}

/** Colonne "scrivibili" per INSERT/UPDATE: esclude identity e computed. */
export function scriptWritableColumns(table: TableInfo): ColumnInfo[] {
  return (table.columns ?? []).filter(c => !c.isIdentity && !c.isComputed)
}

/** SELECT TOP (n) * — stile SSMS "Select Top 1000 Rows". */
export function scriptSelectTable(table: TableInfo, top = 1000): string {
  return `SELECT TOP (${top}) * FROM ${qualified(table.schema, table.name)};\n`
}

/** DROP per qualunque tipo di oggetto scriptabile. */
export function scriptDropObject(kind: ScriptableKind, schema: string, name: string): string {
  const kw =
    kind === 'table'
      ? 'TABLE'
      : kind === 'view'
        ? 'VIEW'
        : kind === 'procedure'
          ? 'PROCEDURE'
          : kind === 'function'
            ? 'FUNCTION'
            : 'TRIGGER'
  return `DROP ${kw} ${qualified(schema, name)};\n`
}

/** INSERT INTO (colonne) VALUES (default) — esclude identity/computed. */
export function scriptInsertTable(table: TableInfo): string {
  const cols = scriptWritableColumns(table)
  const colList = cols.map(c => sqlIdent(c.name)).join(', ')
  const vals = cols.map(c => sqlDefaultForType(c.dataType, c.isNullable)).join(', ')
  return `INSERT INTO ${qualified(table.schema, table.name)} (${colList})\nVALUES (${vals});\n`
}

/** UPDATE t SET col = default WHERE chiave = default — esclude identity/computed e la chiave. */
export function scriptUpdateTable(table: TableInfo): string {
  const key = scriptKeyColumn(table)
  const cols = scriptWritableColumns(table).filter(c => c !== key)
  const sets = cols
    .map(c => `    ${sqlIdent(c.name)} = ${sqlDefaultForType(c.dataType, c.isNullable)}`)
    .join(',\n')
  const where = key
    ? `WHERE ${sqlIdent(key.name)} = ${sqlDefaultForType(key.dataType, key.isNullable)}`
    : 'WHERE /* chiave */'
  return `UPDATE ${qualified(table.schema, table.name)}\nSET\n${sets || '    -- nessuna colonna da aggiornare'}\n${where};\n`
}

/** DELETE FROM t WHERE chiave = default. */
export function scriptDeleteTable(table: TableInfo): string {
  const key = scriptKeyColumn(table)
  const where = key
    ? `WHERE ${sqlIdent(key.name)} = ${sqlDefaultForType(key.dataType, key.isNullable)}`
    : 'WHERE /* chiave */'
  return `DELETE FROM ${qualified(table.schema, table.name)} ${where};\n`
}

// ---------- Snippet statement completi (stile Visual Studio) ----------

export interface StatementSnippet {
  label: string
  detail: string
  insertText: string
  /**
   * True per gli snippet che devono comparire come PAROLA CHIAVE (icona blu, come EXEC) invece che
   * con l'icona "snippet" — richiesta utente: "deve essere come le altre tipo EXEC, una parola
   * chiave, blue". Inseriscono comunque il testo con i segnaposto (tab-stop).
   */
  keyword?: boolean
}

const STATEMENT_SNIPPETS: StatementSnippet[] = [
  {
    label: 'SELECT',
    detail: 'SELECT ... FROM ... (snippet completo)',
    insertText: 'SELECT ${1:*}\nFROM ${2:[schema.]tabella}\nWHERE ${3:/* condizione */}\nORDER BY ${4:1} DESC;\n',
  },
  {
    label: 'INSERT INTO',
    detail: 'INSERT INTO ... (colonne) VALUES (...)',
    insertText: 'INSERT INTO ${1:[schema.]tabella} (${2:col1, col2})\nVALUES (${3:val1, val2});\n',
  },
  {
    label: 'UPDATE',
    detail: 'UPDATE ... SET ... WHERE ...',
    insertText: 'UPDATE ${1:[schema.]tabella}\nSET ${2:colonna} = ${3:valore}\nWHERE ${4:/* condizione */};\n',
  },
  {
    label: 'DELETE FROM',
    detail: 'DELETE FROM ... WHERE ...',
    insertText: 'DELETE FROM ${1:[schema.]tabella}\nWHERE ${2:/* condizione */};\n',
  },
  {
    label: 'MERGE INTO',
    detail: 'MERGE INTO ... USING ... (upsert)',
    insertText: 'MERGE INTO ${1:[schema.]tabella} AS tgt\nUSING ${2:sorgente} AS src\nON ${3:/* condizione */}\nWHEN MATCHED THEN UPDATE SET ${4:col = src.col}\nWHEN NOT MATCHED THEN INSERT (${5:colonne})\nVALUES (${6:src.colonne});\n',
  },
  // TRIGGER: la sintassi ha DUE pezzi (il nome e "ON <tabella>"), quello che si dimentica più
  // spesso — segnalazione utente: "la parola enable o disable non viene fuori dall'intellisense".
  // I segnaposto sono VUOTI (non "[schema.]trigger"): così, fermandosi lì, l'intellisense propone i
  // NOMI VERI dei trigger e poi la tabella di quel trigger (con il testo fisso il popup si
  // filtrava su quello e non proponeva nulla — segnalazione utente).
  {
    label: 'DISABLE TRIGGER',
    detail: 'disabilita un trigger: DISABLE TRIGGER <trigger> ON <tabella>',
    insertText: 'DISABLE TRIGGER ${1} ON ${2};\n',
    keyword: true,
  },
  {
    label: 'DISABLE TRIGGER ALL',
    detail: 'disabilita TUTTI i trigger di una tabella',
    insertText: 'DISABLE TRIGGER ALL ON ${1};\n',
    keyword: true,
  },
  {
    label: 'ENABLE TRIGGER',
    detail: 'abilita un trigger: ENABLE TRIGGER <trigger> ON <tabella>',
    insertText: 'ENABLE TRIGGER ${1} ON ${2};\n',
    keyword: true,
  },
  {
    label: 'ENABLE TRIGGER ALL',
    detail: 'abilita TUTTI i trigger di una tabella',
    insertText: 'ENABLE TRIGGER ALL ON ${1};\n',
    keyword: true,
  },
]

/** Snippet statement che corrispondono al testo digitato (prefisso della keyword). */
export function buildStatementSnippets(word: string): StatementSnippet[] {
  const w = word.trim().toLowerCase()
  if (w.length < 2) return []
  return STATEMENT_SNIPPETS.filter(s => {
    const label = s.label.toLowerCase()
    return label.startsWith(w) || w.startsWith(label)
  })
}

// ---------- Ricerca: gli spazi valgono come % (LIKE) ----------

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Pattern di ricerca: gli spazi separano token che devono comparire in ordine (come %token%). */
export function searchPatternFromQuery(query: string): RegExp | null {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(t => escapeRegex(t))
  if (tokens.length === 0) return null
  return new RegExp(tokens.join('.*'), 'i')
}

/**
 * Parole della query (già "pulite"): spazi = separatori. Serve sia alla ricerca laterale sia
 * all'evidenziazione dei risultati.
 */
export function searchTokens(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * True se una delle candidate corrisponde alla query.
 *
 * RICHIESTA UTENTE: "nella ricerca laterale permetti anche di invertire l'ordine delle parole per
 * trovare comunque il risultato tra i nomi degli oggetti". Prima le parole dovevano comparire NELLO
 * STESSO ORDINE (la query diventava "parola1.*parola2"): "automatismi engine" NON trovava
 * "ws_L2_Engine_Automatismi". Ora ogni parola deve essere presente, in QUALSIASI ordine.
 */
export function searchMatches(query: string, ...candidates: string[]): boolean {
  const token = searchTokens(query)
  if (token.length === 0) return false
  // i candidati (nome, schema…) si guardano INSIEME: "dbo missioni" trova dbo.RUN_MISSIONI anche se
  // le parole stanno "una nel nome e una nello schema".
  const testo = candidates.join(' ').toLowerCase()
  return token.every(t => testo.includes(t.toLowerCase()))
}

// ---------- Affinità colonne digitate (autocompletamento) ----------

function nameTokens(name: string): string[] {
  return name.toLowerCase().split('_').filter(Boolean)
}

/**
 * Punteggio di affinità tra il testo digitato e un nome di colonna:
 * - prefisso esatto: il più alto;
 * - sottostringa nel mezzo (es. "corr" dentro "corridoio");
 * - allineamento ordinato dei token separati da "_" (es. "mis_corr" → "mis_d_corridoio").
 * Restituisce 0 quando non c'è alcuna affinità.
 */
/**
 * PUNTEGGIO di "vicinanza" fra la parola digitata e il nome di un OGGETTO (procedura, funzione, vista,
 * tabella): più alto = più vicino, e il popup ordina dal più alto.
 *
 * SEGNALAZIONE UTENTE: "se cerco qualcosa, ordina per quello che è più vicino: una store che si chiama
 * XX_swap_ecccc e cerco swap deve stare più in alto rispetto alle singole lettere trovate in altri nomi".
 *
 * Scala:
 *   nome identico                    5000
 *   inizia con la parola              4000 + lunghezza
 *   la parola è un PEZZO del nome     3000 + lunghezza   ("_swap_" in "XX_swap_ecccc")
 *   la parola compare dentro          2000 + lunghezza   (contigua, non a inizio)
 *   tutti i pezzi digitati come prefissi di pezzi del nome   1000 (meno i buchi)
 *   solo le lettere in ordine (sparse)  400 - penalità: è l'ultima risorsa
 *   niente                         0
 */
export function objectMatchScore(typed: string, name: string): number {
  const t = typed.trim().toLowerCase()
  if (!t) return 0
  const n = name.toLowerCase()
  // si confronta sul nome senza schema ("dbo.xx_swap" → "xx_swap")
  const base = n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : n
  const lenBonus = Math.min(60, t.length * 6)
  /** Dove compare la parola: più è all'inizio, più il nome è "vicino" (e i nomi corti valgono di più). */
  const idx = base.indexOf(t)
  const posBonus = idx <= 0 ? 40 : Math.max(0, 40 - idx * 3)
  const cortoBonus = Math.max(0, 30 - Math.floor(base.length / 8))
  if (base === t) return 5000 + lenBonus
  if (base.startsWith(t)) return 4000 + lenBonus + cortoBonus
  if (base.includes(`_${t}_`) || base.includes(`_${t}`) || base.includes(`${t}_`))
    return 3000 + lenBonus + posBonus + cortoBonus
  if (idx >= 0) return 2000 + lenBonus + posBonus + cortoBonus
  // pezzi (separati da _ . o maiuscole) che iniziano con i pezzi digitati
  const tt = nameTokens(t)
  const nt = nameTokens(base)
  if (tt.length > 0 && nt.length > 0) {
    let i = 0
    let j = 0
    let score = 0
    let gaps = 0
    while (i < tt.length && j < nt.length) {
      if (nt[j].startsWith(tt[i])) {
        score += 100 + Math.min(40, tt[i].length * 4)
        i++
        j++
      } else {
        gaps++
        j++
      }
    }
    if (i === tt.length) return Math.max(50, 1000 + score - gaps * 25)
  }
  // solo le lettere, in ordine ma sparse: va bene che ci siano, ma in fondo
  let k = 0
  for (const ch of base) {
    if (ch === t[k]) k++
    if (k === t.length) break
  }
  if (k === t.length) return Math.max(1, 400 - Math.min(300, (base.length - t.length) * 4))
  return 0
}

export function columnMatchScore(typed: string, columnName: string): number {
  const t = typed.trim().toLowerCase()
  const n = columnName.toLowerCase()
  if (!t) return 0
  if (n.startsWith(t)) return 1000 + t.length * 10
  if (n.includes(t)) return 700 + t.length * 5
  const tt = nameTokens(t)
  const nt = nameTokens(n)
  if (tt.length === 0 || nt.length === 0) return 0
  // ogni token digitato deve essere prefisso di un token colonna, in ordine
  let i = 0
  let j = 0
  let score = 0
  let gaps = 0
  while (i < tt.length && j < nt.length) {
    if (nt[j].startsWith(tt[i])) {
      score += 100 + Math.min(40, tt[i].length * 4)
      i++
      j++
    } else {
      gaps++
      j++
    }
  }
  if (i < tt.length) return 0 // non tutti i token digitati sono stati trovati
  if (nt[0].startsWith(tt[0])) score += 60
  return Math.max(0, score - gaps * 25)
}

/** Colonna sinistra di un confronto: "ON a.col = " / "WHERE col = " (prima del cursore). */
export interface OnLeftColumn {
  name: string
  /** Qualificatore se presente (alias o nome tabella). */
  qualifier: string | null
}

/**
 * filterText STABILE per le voci di colonne (select-list e contesti di colonna):
 * il NOME della colonna, mai la parola digitata. Monaco, a ogni carattere digitato,
 * RIFILTRA le voci già calcolate con la parola corrente (senza richiamare il provider):
 * se filterText fosse la parola digitata (es. "mis"), digitare un carattere in più
 * ("MIS_") renderebbe "mis_" non più corrispondente a "mis" → il popup si svuota
 * ("mi toglie tutti i campi di missioni"). Con il nome colonna ogni prefisso digitato
 * continua a matchare ("mis", "mis_", "mis_u" → "MIS_UDC"). L'ordine resta il nostro (sortText).
 */
export function completionFilterText(columnName: string): string {
  return columnName
}

/**
 * Colonna sinistra di un confronto: "ON a.col = " / "WHERE col = " (prima del cursore).
 * Accetta anche una parola già avviata dopo "=" (es. "ON mis_corr = cel") per poter
 * suggerire la controparte mentre si digita.
 */
export function detectLeftColumnInOn(textBefore: string): OnLeftColumn | null {
  // accetta anche la parentesi subito dopo la keyword: "ON (GM_PIAZZOLA = pia"
  const re = /(?:\bON\b|\bAND\b|\bOR\b|\bWHERE\b|\bHAVING\b)\s*\(?\s*(?:\[?([A-Za-z_][\w]*)\]?\s*\.\s*)?\[?([A-Za-z_][\w]*)\]?\s*=\s*(?:\[?[A-Za-z_][\w]*\]?)?$/i
  const m = re.exec(textBefore)
  if (!m) return null
  return { name: m[2], qualifier: m[1] ?? null }
}

/** Colonna "corrispondente" su un'altra tabella (controparte di un JOIN). */
export interface JoinCounterpart {
  column: ColumnInfo
  table: TableInfo
  score: number
  viaFk: boolean
}

/** Condizione aggiuntiva di JOIN suggerita: "AND colA = colB". */
export interface JoinConditionSuggestion {
  text: string
  left: string
  right: string
  score: number
}

/** Token iniziali condivisi (famiglia): "mis_d_corridoio" e "mis_d_cella" → ["mis","d"]. */
function sharedLeadingTokens(a: string, b: string): number {
  const ta = a.toLowerCase().split('_').filter(Boolean)
  const tb = b.toLowerCase().split('_').filter(Boolean)
  let n = 0
  while (n < ta.length && n < tb.length && ta[n] === tb[n]) n++
  return n
}

/**
 * Condizioni di JOIN aggiuntive per la clausola ON corrente:
 * quando l'ON ha già "MIS_D_CORRIDOIO = CEL_CORRIDOIO" propone le altre coppie FK
 * tra le stesse tabelle ("AND MIS_D_CELLA = CEL_CELLA"), dando priorità a quelle
 * della stessa relazione (stessa famiglia di token, es. MIS_D_*), come Visual Studio.
 */
export function buildJoinConditionSuggestions(
  stmtText: string,
  stmtBefore: string,
  summary: DatabaseSummary,
): JoinConditionSuggestion[] {
  const refs = extractStatementTableRefs(stmtText).filter(r => r.kind !== 'into')
    .map(r => ({ r, table: summary.tables.find(t => t.name.toLowerCase() === r.tableName.toLowerCase()) }))
    .filter((x): x is { r: StatementTableRef; table: TableInfo } => x.table !== undefined)
  if (refs.length < 2) return []

  // testo dell'ultima clausola ON (dopo l'ultima parola ON nel testo prima del cursore)
  const onMatches = [...stmtBefore.matchAll(/\bON\b/gi)]
  if (onMatches.length === 0) return []
  const onText = stmtBefore.slice(onMatches[onMatches.length - 1].index)

  // coppie già scritte dentro l'ON (in qualsiasi ordine)
  const used = new Set<string>()
  for (const m of onText.matchAll(/([A-Za-z_][\w]*)\s*=\s*([A-Za-z_][\w]*)/gi)) {
    used.add([m[1].toLowerCase(), m[2].toLowerCase()].sort().join('='))
  }
  // l'ON ha già almeno una condizione? → le ulteriori coppie iniziano con "AND";
  // con l'ON VUOTO la prima condizione non deve avere "AND" (non c'è nulla da concatenare)
  const hasConditions = used.size > 0

  // con l'ON vuoto: la tabella appena unita (dopo l'ultimo JOIN) — le prime condizioni
  // devono collegare QUELLA tabella al resto, non proporre coppie di altri JOIN
  const joinMatches = [...stmtText.matchAll(/\bJOIN\s+((?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*))?)/gi)]
  const lastJoinTable = joinMatches.length > 0
    ? joinMatches[joinMatches.length - 1][1].replace(/[\[\]\s]/g, '').split('.').pop()?.toLowerCase()
    : null

  // nomi colonna per tabella (minuscoli) per decidere la qualifica
  const colByKey = new Map<string, Set<string>>()
  for (const { table } of refs) {
    const key = `${table.schema}.${table.name}`
    colByKey.set(key, new Set((table.columns ?? []).map(c => c.name.toLowerCase())))
  }

  // Coppia di tabelle dell'ON corrente (dalle colonne scritte, qualificate o univoche):
  // le condizioni aggiuntive devono riguardare SOLO quelle due tabelle, altrimenti
  // con più join comparirebbero coppie di altri JOIN o self-FK (rumore).
  const onTableKeys = new Set<string>()
  for (const m of onText.matchAll(/(?:\[?([A-Za-z_][\w]*)\]?\s*\.\s*)?\[?([A-Za-z_][\w]*)\]?/gi)) {
    const qual = m[1]?.toLowerCase()
    const col = m[2].toLowerCase()
    if (!col) continue
    if (qual) {
      const ref = refs.find(x => (x.r.alias ?? x.r.tableName).toLowerCase() === qual)
      if (ref) onTableKeys.add(`${ref.table.schema}.${ref.table.name}`)
    } else {
      const owners = refs.filter(x => (x.table.columns ?? []).some(c => c.name.toLowerCase() === col))
      if (owners.length === 1) onTableKeys.add(`${owners[0].table.schema}.${owners[0].table.name}`)
    }
  }
  const hasOnPair = onTableKeys.size >= 2

  // Raggruppa le FK per NOME del vincolo: ogni voce = un vincolo con le sue coppie
  // non ancora scritte (es. "AND MIS_D_CORRIDOIO = CEL_CORRIDOIO AND MIS_D_CELLA = CEL_CELLA").
  const byFk = new Map<string, ForeignKeyInfo[]>()
  for (const fk of summary.foreignKeys) {
    const parentKey = `${fk.schema}.${fk.table}`
    const childKey = `${fk.refSchema}.${fk.refTable}`
    // self-FK: quasi mai utili come condizione aggiuntiva di un ON tra tabelle diverse
    if (parentKey.toLowerCase() === childKey.toLowerCase()) continue
    // se l'ON ha una coppia determinata, restano solo le relazioni tra quelle due tabelle
    if (hasOnPair && (!onTableKeys.has(parentKey) || !onTableKeys.has(childKey))) continue
    // con l'ON vuoto restano solo le relazioni che coinvolgono la tabella appena unita
    if (!hasConditions && lastJoinTable) {
      const parentName = fk.table.toLowerCase()
      const childName = fk.refTable.toLowerCase()
      if (parentName !== lastJoinTable && childName !== lastJoinTable) continue
    }
    const parent = refs.find(r => `${r.table.schema}.${r.table.name}`.toLowerCase() === parentKey.toLowerCase())
    const child = refs.find(r => `${r.table.schema}.${r.table.name}`.toLowerCase() === childKey.toLowerCase())
    if (!parent || !child) continue
    const pairKey = [fk.column.toLowerCase(), fk.refColumn.toLowerCase()].sort().join('=')
    if (used.has(pairKey)) continue
    const key = fk.name || `${fk.table}.${fk.refTable}`
    const list = byFk.get(key)
    if (list) list.push(fk)
    else byFk.set(key, [fk])
  }

  const out: JoinConditionSuggestion[] = []
  // famiglia dell'ultima coppia scritta (per dare priorità alla stessa relazione)
  let lastLeft = ''
  for (const m of onText.matchAll(/([A-Za-z_][\w]*)\s*=\s*([A-Za-z_][\w]*)/gi)) lastLeft = m[1]

  for (const fks of byFk.values()) {
    const parts: string[] = []
    const first = fks[0]
    const parent = refs.find(r => `${r.table.schema}.${r.table.name}`.toLowerCase() === `${first.schema}.${first.table}`.toLowerCase())!
    const child = refs.find(r => `${r.table.schema}.${r.table.name}`.toLowerCase() === `${first.refSchema}.${first.refTable}`.toLowerCase())!
    const parentCols = colByKey.get(`${parent.table.schema}.${parent.table.name}`) ?? new Set()
    const childCols = colByKey.get(`${child.table.schema}.${child.table.name}`) ?? new Set()
    let famScore = 0
    for (const fk of fks) {
      const leftPart = parentCols.has(fk.column.toLowerCase()) && !childCols.has(fk.column.toLowerCase())
        ? fk.column
        : `${parent.table.name}.${fk.column}`
      const rightPart = childCols.has(fk.refColumn.toLowerCase()) && !parentCols.has(fk.refColumn.toLowerCase())
        ? fk.refColumn
        : `${child.table.name}.${fk.refColumn}`
      parts.push(`${sqlIdent(leftPart)} = ${sqlIdent(rightPart)}`)
      if (lastLeft) famScore = Math.max(famScore, sharedLeadingTokens(lastLeft, fk.column) * 400)
    }
    out.push({
      text: `${hasConditions ? 'AND ' : ''}${parts.join(' AND ')}`,
      left: fks[0].column,
      right: fks[0].refColumn,
      score: 1000 + famScore,
    })
  }

  return out.sort((a, b) => b.score - a.score)
}

/**
 * Controparti di una colonna tra le tabelle dello statement:
 * prima le FK esatte (colonna sinistra = colonna di una FK → colonna referenziata),
 * poi le colonne che condividono almeno un token di nome (es. "mis_d_cella" → "cel_cella").
 */
export function findJoinCounterparts(
  leftColumnName: string,
  leftTable: TableInfo | null,
  statementTables: TableInfo[],
  foreignKeys: ForeignKeyInfo[],
): JoinCounterpart[] {
  const out: JoinCounterpart[] = []
  const seen = new Set<string>()
  const leftKey = leftTable ? `${leftTable.schema}.${leftTable.name}` : ''
  const add = (c: ColumnInfo, t: TableInfo, score: number, viaFk: boolean) => {
    const key = `${t.schema}.${t.name}.${c.name}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ column: c, table: t, score, viaFk })
  }
  if (leftTable) {
    for (const fk of foreignKeys) {
      const fkMatch =
        fk.schema.toLowerCase() === leftTable.schema.toLowerCase() &&
        fk.table.toLowerCase() === leftTable.name.toLowerCase() &&
        fk.column.toLowerCase() === leftColumnName.toLowerCase()
      if (!fkMatch) continue
      const refTable = statementTables.find(
        t =>
          t.schema.toLowerCase() === fk.refSchema.toLowerCase() &&
          t.name.toLowerCase() === fk.refTable.toLowerCase(),
      )
      const refCol = refTable?.columns?.find(
        c => c.name.toLowerCase() === fk.refColumn.toLowerCase(),
      )
      if (refTable && refCol) add(refCol, refTable, 2000, true)
    }
  }

  // Partner con chiave condivisa: colonne di ALTRE tabelle che referenziano lo STESSO
  // target della colonna sinistra (es. GM_PIAZZOLA → PZ_PIAZZOLA e BPZ_PIAZZOLA → PZ_PIAZZOLA:
  // sono i partner di join naturali, da proporre per primi).
  if (leftTable) {
    const leftTargets = new Set<string>()
    for (const fk of foreignKeys) {
      if (
        fk.schema.toLowerCase() === leftTable.schema.toLowerCase() &&
        fk.table.toLowerCase() === leftTable.name.toLowerCase() &&
        fk.column.toLowerCase() === leftColumnName.toLowerCase()
      ) {
        leftTargets.add(`${fk.refSchema}.${fk.refTable}.${fk.refColumn}`.toLowerCase())
      }
    }
    if (leftTargets.size > 0) {
      for (const t of statementTables) {
        if (t.schema.toLowerCase() === leftTable.schema.toLowerCase() && t.name.toLowerCase() === leftTable.name.toLowerCase()) continue
        for (const c of t.columns ?? []) {
          for (const fk of foreignKeys) {
            if (
              fk.table.toLowerCase() === t.name.toLowerCase() &&
              fk.column.toLowerCase() === c.name.toLowerCase() &&
              leftTargets.has(`${fk.refSchema}.${fk.refTable}.${fk.refColumn}`.toLowerCase())
            ) {
              add(c, t, 1500, true)
              break
            }
          }
        }
      }
    }
  }
  const leftTokens = nameTokens(leftColumnName).filter(tok => tok.length >= 3)
  if (leftTokens.length > 0) {
    for (const t of statementTables) {
      if (leftTable && `${t.schema}.${t.name}` === leftKey) continue
      for (const c of t.columns ?? []) {
        const cTokens = nameTokens(c.name).filter(tok => tok.length >= 3)
        let shared = 0
        for (const lt of leftTokens) {
          if (cTokens.some(ct => ct.startsWith(lt) || lt.startsWith(ct))) shared++
        }
        if (shared > 0 && c.name.toLowerCase() !== leftColumnName.toLowerCase()) {
          add(c, t, 100 + shared * 50, false)
        }
      }
    }
  }
  return out.sort((a, b) => b.score - a.score)
}

/** Suggerimento di colonna per i contesti WHERE/ON/HAVING/GROUP/ORDER/SET. */
export interface ColumnContextSuggestion {
  name: string
  insertText: string
  dataType: string
  isNullable: boolean
  isIdentity: boolean
  ownerLabel: string
  shared: boolean
  documentation: string
  score: number
  /** True se è una controparte di JOIN (FK o token condiviso), non una colonna dello statement. */
  counterpart: boolean
}

/** Nomi (minuscoli) delle colonne coinvolte in foreign key: sono le "chiavi" usate nei JOIN/WHERE reali. */
export function fkColumnNames(foreignKeys: ForeignKeyInfo[]): Set<string> {
  const set = new Set<string>()
  for (const fk of foreignKeys) {
    set.add(fk.column.toLowerCase())
    set.add(fk.refColumn.toLowerCase())
  }
  return set
}

/** Proprietario di una colonna nello statement: la tabella e l'alias con cui è scritta (o null). */
interface ColOwner {
  table: TableInfo
  alias: string | null
}

/**
 * Chiave di un riferimento di tabella: tabella + alias scritto. Serve a NON contare due volte la
 * stessa tabella quando lo statement la cita più volte (es. `FROM DAT_UDC du … WHERE EXISTS
 * (SELECT 1 FROM DAT_UDC)`): erano proprietari "in più" che facevano sembrare condivisa una
 * colonna univoca, e l'intellisense ci aggiungeva il nome tabella (segnalazione utente).
 */
function refKey(table: TableInfo, alias: string | null): string {
  return `${table.schema}.${table.name}#${(alias ?? '').toLowerCase()}`
}

/** Tabella di un riferimento, deduplicata per tabella+alias (l'ordine di scrittura è mantenuto). */
export function dedupRefs<T extends { r: StatementTableRef; table: TableInfo }>(refs: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const x of refs) {
    const key = refKey(x.table, x.r.alias)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(x)
  }
  return out
}

/**
 * True se la colonna va QUALIFICATA (alias.col / tabella.col):
 * - esiste in due tabelle DIVERSE dello statement; oppure
 * - la STESSA tabella compare con due ALIAS espliciti diversi (self-join: `FROM T a JOIN T b`).
 * Un secondo riferimento alla stessa tabella senza alias — tipico delle sotto-query
 * (`EXISTS (SELECT 1 FROM T)`) — NON rende ambigua la colonna: prima bastava quello per
 * aggiungere il nome tabella anche a colonne univoche.
 */
function colonnaCondivisa(owners: ColOwner[]): boolean {
  if (owners.length < 2) return false
  const tabelle = new Set(owners.map(o => `${o.table.schema}.${o.table.name}`))
  if (tabelle.size > 1) return true
  const aliasEspliciti = new Set(
    owners.map(o => o.alias?.toLowerCase()).filter((a): a is string => !!a),
  )
  return aliasEspliciti.size > 1
}

/**
 * Elenco ordinato di colonne per il contesto colonna corrente:
 * - se c'è una colonna sinistra in "ON/WHERE ... = " → prima le sue controparti (FK, poi token);
 * - se il cursore è dentro una parola → solo le colonne con affinità, ordinate per punteggio;
 * - altrimenti tutte le colonne delle tabelle dello statement.
 */
export function buildColumnContextSuggestions(
  stmtText: string,
  stmtBefore: string,
  typedWord: string,
  summary: DatabaseSummary,
  columnHistoryBoost: (columnName: string) => number = () => 0,
): ColumnContextSuggestion[] {
  // il BERSAGLIO di "SELECT … INTO #tmp" non è una sorgente: senza questo filtro le colonne del
  // temp venivano proposte qualificate ("[#tmpEsequi].COLONNA") dentro lo stesso statement
  const refTables = statementSourceTables(stmtText, summary)

  // proprietari per nome colonna (label = alias o nome tabella) e chiave per alias/tabella.
  // I riferimenti ripetuti alla STESSA tabella+alias non contano due volte (sotto-query).
  const colOwners = new Map<string, { col: ColumnInfo; table: TableInfo; label: string; alias: string | null }[]>()
  const aliasToKey = new Map<string, string>()
  for (const { r, table } of dedupRefs(refTables)) {
    const label = r.alias ?? table.name
    aliasToKey.set(label.toLowerCase(), `${table.schema}.${table.name}`)
    for (const c of table.columns ?? []) {
      const lower = c.name.toLowerCase()
      const entry = { col: c, table, label, alias: r.alias ?? null }
      const list = colOwners.get(lower)
      if (list) list.push(entry)
      else colOwners.set(lower, [entry])
    }
  }
  /** True se la colonna di quel nome va qualificata (vedi colonnaCondivisa). */
  const condivisa = (colName: string): boolean =>
    colonnaCondivisa(colOwners.get(colName.toLowerCase()) ?? [])

  const statementTables = refTables.map(x => x.table)

  // controparti (FK esatte + token condivisi) della colonna sinistra se presente
  const left = detectLeftColumnInOn(stmtBefore)
  let leftTable: TableInfo | null = null
  if (left) {
    if (left.qualifier) {
      const key = aliasToKey.get(left.qualifier.toLowerCase())
      leftTable = statementTables.find(t => `${t.schema}.${t.name}` === key) ?? null
    }
    if (!leftTable) {
      const owners = colOwners.get(left.name.toLowerCase())
      if (owners && owners.length === 1) leftTable = owners[0].table
    }
  }
  const counterpartKey = new Set<string>()
  const counterpartList: JoinCounterpart[] = left
    ? findJoinCounterparts(left.name, leftTable, statementTables, summary.foreignKeys)
    : []
  for (const cp of counterpartList) counterpartKey.add(`${cp.table.schema}.${cp.table.name}.${cp.column.name}`)

  const insertTextFor = (c: ColumnInfo, t: TableInfo): string => {
    if (!condivisa(c.name)) return sqlIdent(c.name)
    const owners = colOwners.get(c.name.toLowerCase()) ?? []
    const entry = owners.find(o => `${o.table.schema}.${o.table.name}` === `${t.schema}.${t.name}`)
    return `${sqlIdent(entry?.label ?? t.name)}.${sqlIdent(c.name)}`
  }

  const docFor = (c: ColumnInfo, t: TableInfo): string => {
    const owners = colOwners.get(c.name.toLowerCase()) ?? []
    const visti = new Set<string>()
    const elenco: { table: TableInfo; alias: string | null }[] = []
    for (const o of owners) {
      const key = refKey(o.table, o.alias)
      if (visti.has(key)) continue
      visti.add(key)
      elenco.push({ table: o.table, alias: o.alias })
    }
    return columnInfoMarkdown(t, c, elenco)
  }

  const out: ColumnContextSuggestion[] = []
  // 1) controparti del JOIN (filtrate per affinità se si sta già digitando una parola)
  const wantTyped = typedWord.trim().length > 0
  for (const cp of counterpartList) {
    if (wantTyped && columnMatchScore(typedWord, cp.column.name) <= 0) continue
    out.push({
      name: cp.column.name,
      insertText: insertTextFor(cp.column, cp.table),
      dataType: cp.column.dataType,
      isNullable: cp.column.isNullable,
      isIdentity: cp.column.isIdentity,
      ownerLabel: `${cp.table.schema}.${cp.table.name}${cp.viaFk ? ' · FK' : ' · corrispondente'}`,
      shared: condivisa(cp.column.name),
      documentation: docFor(cp.column, cp.table),
      score: cp.score,
      counterpart: true,
    })
  }
  // 2) colonne dello statement (con affinità se si sta digitando)
  const fkCols = fkColumnNames(summary.foreignKeys)
  const ranked: { s: ColumnContextSuggestion }[] = []
  for (const [, owners] of colOwners) {
    const first = owners[0]
    const key = `${first.table.schema}.${first.table.name}.${first.col.name}`
    if (counterpartKey.has(key)) continue
    // la colonna sinistra del confronto è già scritta: non va riproposta
    if (left && first.col.name.toLowerCase() === left.name.toLowerCase()) continue
    const base = wantTyped ? columnMatchScore(typedWord, first.col.name) : 1
    if (base <= 0) continue
    const fkBoost = fkCols.has(first.col.name.toLowerCase()) ? 150 : 0
    const histBoost = columnHistoryBoost(first.col.name) * 120
    ranked.push({
      s: {
        name: first.col.name,
        insertText: insertTextFor(first.col, first.table),
        dataType: first.col.dataType,
        isNullable: first.col.isNullable,
        isIdentity: first.col.isIdentity,
        ownerLabel: condivisa(first.col.name) ? [...new Set(owners.map(o => o.label))].join(', ') : first.label,
        shared: condivisa(first.col.name),
        documentation: docFor(first.col, first.table),
        score: base + fkBoost + histBoost,
        counterpart: false,
      },
    })
  }
  ranked.sort((a, b) => b.s.score - a.s.score)
  out.push(...ranked.map(x => x.s))
  return out
}

/** Colonne di una tabella qualificata con il suo alias/nome (es. dopo "r." o "RUN_MISSIONI."). */
export interface QualifiedColumnSuggestion {
  name: string
  insertText: string
  dataType: string
  isNullable: boolean
  documentation: string
}

/**
 * Suggerisce le colonne di una tabella quando il testo prima del cursore termina
 * con "alias." o "tabella." (es. "FROM RUN_MISSIONI r WHERE r.").
 * Restituisce l'elenco qualificato con il prefisso digitato.
 */
/**
 * Qualificatore (alias o nome tabella) che precede il punto: "pippo.", "[pippo].", "#tmp.",
 * "@tab.", e anche mentre si digita il campo ("pippo.X"). Il '#'/'@' e le parentesi quadre
 * servono per le tabelle temporanee e per gli alias scritti con le parentesi.
 */
export function qualifierBeforeDot(prefix: string): string | null {
  const m = /(?:\[([^\]]+)\]|([#@]?[A-Za-z_][A-Za-z0-9_]*))\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)?$/.exec(prefix)
  if (!m) return null
  return m[1] ?? m[2] ?? null
}

export function buildQualifiedColumnSuggestions(
  stmtText: string,
  prefix: string,
  summary: DatabaseSummary,
): QualifiedColumnSuggestion[] {
  // identificatore prima del punto finale (es. "r." / "[r]." / "#tmp.")
  const qualifier = qualifierBeforeDot(prefix)
  if (!qualifier) return []

  // mappa alias/tabella → TableInfo per lo statement
  const refs = extractStatementTableRefs(stmtText).filter(r => r.kind !== 'into')
    .map(r => ({ r, table: summary.tables.find(t => t.name.toLowerCase() === r.tableName.toLowerCase()) }))
    .filter((x): x is { r: StatementTableRef; table: TableInfo } => x.table !== undefined)

  const table =
    refs.find(({ r }) => (r.alias ?? r.tableName).toLowerCase() === qualifier.toLowerCase())?.table ??
    // tabelle locali note solo per nome: le tabelle DERIVATE "(select …) t" e le temporanee
    // senza alias non compaiono fra i riferimenti FROM/JOIN, ma il sommario le porta con il
    // nome con cui si qualificano le loro colonne (per la derivata è l'alias stesso).
    summary.tables.find(t => t.name.toLowerCase() === qualifier.toLowerCase())
  if (table?.columns) {
    // insertText = SOLO il nome della colonna: il qualificatore (e il punto) sono già nel testo
    // ("p." + "X_SCO"), altrimenti confermando il suggerimento si otterrebbe "p.p.X_SCO".
    return table.columns.map(c => ({
      name: c.name,
      insertText: sqlIdent(c.name),
      dataType: c.dataType,
      isNullable: c.isNullable,
      documentation: columnInfoMarkdown(table, c),
    }))
  }

  // FUNZIONI TABELLARI: "FROM dbo.fn_x() a" → scrivendo "a." (o "fn_x.") si propongono le
  // colonne restituite dalla funzione (segnalato dall'utente: il popup restava vuoto).
  const fn = extractTableValuedFunctionRefs(stmtText).find(
    f => (f.alias ?? f.name).toLowerCase() === qualifier.toLowerCase() || f.name.toLowerCase() === qualifier.toLowerCase(),
  )
  if (!fn) return []
  const info =
    summary.functions.find(
      f =>
        f.name.toLowerCase() === fn.name.toLowerCase() &&
        (!fn.schema || f.schema.toLowerCase() === fn.schema.toLowerCase()),
    ) ?? summary.functions.find(f => f.name.toLowerCase() === fn.name.toLowerCase())
  const colonne = info?.columns ?? []
  return colonne.map(c => ({
    name: c.name,
    insertText: sqlIdent(c.name),
    dataType: c.dataType,
    isNullable: c.isNullable,
    documentation: `${sqlIdent(info!.schema)}.${sqlIdent(info!.name)}() · colonna restituita dalla funzione`,
  }))
}

/** Nome di funzione tabellare: "schema.nome" (o solo "nome" → schema nullo). */
export interface TableValuedFunctionRef {
  schema: string | null
  name: string
  alias: string | null
}

/**
 * Funzioni TABELLARI richiamate nello statement: "FROM dbo.fn_x()", "JOIN fn_y (1) a".
 * Riconosce l'eventuale alias (con o senza AS) e ignora le funzioni di sistema a colonna singola.
 */
export function extractTableValuedFunctionRefs(stmtText: string): TableValuedFunctionRef[] {
  const code = stmtText.replace(/'[^']*'/g, "''")
  const re =
    /\b(?:FROM|JOIN)\s+((?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*))?)\s*\(([^()]*)\)\s*(?:AS\s+)?(\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)?/gi
  const out: TableValuedFunctionRef[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(code)) !== null) {
    const raw = m[1].replace(/[\[\]\s]/g, '')
    const parti = raw.split('.')
    const nome = parti[parti.length - 1]
    const schema = parti.length > 1 ? parti[0] : null
    const aliasGrezzo = (m[3] ?? '').replace(/[\[\]\s]/g, '')
    // l'alias non può essere una parola chiave che segue la funzione
    const alias =
      aliasGrezzo && !/^(ON|WHERE|GROUP|ORDER|INNER|LEFT|RIGHT|FULL|CROSS|JOIN|HAVING|UNION|OPTION|WITH)$/i.test(aliasGrezzo)
        ? aliasGrezzo
        : null
    out.push({ schema, name: nome, alias })
  }
  return out
}

/**
 * SORGENTI di colonne dello statement: tabelle/viste (FROM/JOIN) PIÙ le FUNZIONI TABELLARI
 * richiamate con un alias ("FROM dbo.fn_x() tt").
 *
 * SEGNALAZIONE UTENTE: con "FROM dbo.fn_Custom_PK_ReadyLine('') tt INNER JOIN DAT_ORDINI …" solo
 * "tt.colonna" funzionava: scrivendo il nome del campo senza alias (nella SELECT, nella WHERE o dentro
 * count(…)) l'intellisense non proponeva nulla, perché le colonne restituite dalla funzione non
 * entravano fra le "tabelle dello statement".
 */
export function statementSourceTables(
  stmtText: string,
  summary: DatabaseSummary,
): { r: StatementTableRef; table: TableInfo }[] {
  const out: { r: StatementTableRef; table: TableInfo }[] = []
  for (const r of extractStatementTableRefs(stmtText).filter(x => x.kind !== 'into')) {
    const table = summary.tables.find(t => t.name.toLowerCase() === r.tableName.toLowerCase())
    if (table) out.push({ r, table })
  }
  // funzioni tabellari: la "tabella" è la funzione stessa, con il nome = alias della query
  for (const f of extractTableValuedFunctionRefs(stmtText)) {
    const fn =
      summary.functions.find(
        x => x.name.toLowerCase() === f.name.toLowerCase() && (!f.schema || x.schema.toLowerCase() === f.schema.toLowerCase()),
      ) ?? summary.functions.find(x => x.name.toLowerCase() === f.name.toLowerCase())
    if (!fn || !fn.columns || fn.columns.length === 0) continue
    const nome = f.alias ?? fn.name
    out.push({
      r: { tableName: nome, alias: f.alias, kind: 'from' },
      table: { schema: fn.schema, name: nome, columns: fn.columns } as TableInfo,
    })
  }
  return out
}

// ---------- Parsing EXEC (autocompletamento parametri delle stored procedure) ----------

export interface ExecContext {
  schema: string | null
  name: string
  /** Offset della fine del nome procedura (dove iniziano i parametri). */
  nameEnd: number
}

/** Trova l'ultima chiamata EXEC/EXECUTE con nome procedura nel testo. */
export function findExecContext(text: string): ExecContext | null {
  const re = /\bEXEC(?:UTE)?\s+((?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*))?)/gi
  let m: RegExpExecArray | null
  let last: RegExpExecArray | null = null
  while ((m = re.exec(text)) !== null) last = m
  if (!last) return null
  const parts = last[1].replace(/[\[\]\s]/g, '').split('.')
  const schema = parts.length > 1 ? parts[0] : null
  return { schema, name: parts[parts.length - 1], nameEnd: last.index + last[0].length }
}

// ---------- Palette colori tabelle ----------

const TABLE_COLOR_PALETTE = [
  'sql-tbl-0',
  'sql-tbl-1',
  'sql-tbl-2',
  'sql-tbl-3',
  'sql-tbl-4',
  'sql-tbl-5',
  'sql-tbl-6',
  'sql-tbl-7',
  'sql-tbl-8',
  'sql-tbl-9',
  'sql-tbl-10',
  'sql-tbl-11',
]

/** Classe colore stabile per tabella (hash del nome): tabelle diverse → colori diversi. */
export function colorClassFor(tableKey: string): string {
  let h = 0
  for (let i = 0; i < tableKey.length; i++) h = (h * 31 + tableKey.charCodeAt(i)) >>> 0
  return TABLE_COLOR_PALETTE[h % TABLE_COLOR_PALETTE.length]
}

/**
 * Assegna ai `tableKeys` del documento classi colore TUTTE diverse (finché ci sono
 * colori disponibili): se l'hash di due tabelle collide (es. in una query con 4
 * tabelle ne comparivano solo 2 di colori), la seconda viene spostata sul primo
 * colore libero della palette — così OGNI tabella ha il suo colore.
 * Il colore resta stabile quando non ci sono collisioni (stesso hash di prima).
 */
export function colorClassMapForKeys(keys: Iterable<string>): Map<string, string> {
  const map = new Map<string, string>()
  const used = new Set<string>()
  for (const key of keys) {
    let cls = colorClassFor(key)
    let guard = 0
    while (used.has(cls) && guard < TABLE_COLOR_PALETTE.length) {
      const idx = TABLE_COLOR_PALETTE.indexOf(cls)
      cls = TABLE_COLOR_PALETTE[(idx + 1) % TABLE_COLOR_PALETTE.length]
      guard += 1
    }
    used.add(cls)
    map.set(key, cls)
  }
  return map
}

// ---------- Tokenizer SQL + colorazione tabelle/colonne ----------

export interface SqlToken {
  /** Offset assoluti nel testo. */
  start: number
  end: number
  text: string
  lower: string
  /** True se il token è preceduto da un punto (riferimento qualificato es. alias.col). */
  qualified: boolean
  /** Testo del token qualificatore (prima del punto), se presente. */
  qualifier: string | null
}

function skipSqlString(text: string, start: number): number {
  const q = text[start]
  let i = start + 1
  while (i < text.length) {
    if (text[i] === q) {
      if (text[i + 1] === q) {
        i += 2
        continue
      }
      return i + 1
    }
    i++
  }
  return text.length
}

/** Estrae gli identificatori (parole e [bracket]) dal testo, ignorando stringhe e commenti. */
export function tokenizeSql(text: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      i = skipSqlString(text, i)
      continue
    }
    if (ch === '-' && text[i + 1] === '-') {
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === '[') {
      const end = text.indexOf(']', i + 1)
      if (end === -1) break
      const raw = text.slice(i, end + 1)
      const prev = tokens[tokens.length - 1]
      tokens.push({
        start: i,
        end: end + 1,
        text: raw.replace(/[\[\]]/g, ''),
        lower: raw.replace(/[\[\]]/g, '').toLowerCase(),
        qualified: i > 0 && text[i - 1] === '.',
        qualifier: i > 0 && text[i - 1] === '.' && prev && prev.end === i - 1 ? prev.text : null,
      })
      i = end + 1
      continue
    }
    if (/[A-Za-z_#]/.test(ch)) {
      // '#' ammesso: identificatori di tabelle temporanee (#temp, ##temp)
      let j = i
      while (j < n && /[A-Za-z0-9_#]/.test(text[j])) j++
      const prev = tokens[tokens.length - 1]
      tokens.push({
        start: i,
        end: j,
        text: text.slice(i, j),
        lower: text.slice(i, j).toLowerCase(),
        qualified: i > 0 && text[i - 1] === '.',
        qualifier: i > 0 && text[i - 1] === '.' && prev && prev.end === i - 1 ? prev.text : null,
      })
      i = j
      continue
    }
    i++
  }
  return tokens
}

/** Keyword che, a inizio riga (fuori parentesi), aprono una nuova istruzione di un batch senza ';'. */
const SQL_STATEMENT_STARTERS = new Set([
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'EXEC', 'EXECUTE', 'DECLARE', 'SET',
  'PRINT', 'IF', 'WHILE', 'BEGIN', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'USE', 'GO',
  'BACKUP', 'RESTORE', 'GRANT', 'REVOKE', 'DENY', 'WITH', 'COMMIT', 'ROLLBACK', 'SAVE',
  'RAISERROR', 'THROW', 'RETURN', 'WAITFOR', 'CHECKPOINT', 'DBCC', 'KILL',
])

/**
 * Offset di inizio di ogni statement SQL: dopo i ';' fuori da stringhe/commenti,
 * dopo una riga "GO" e dopo un a-capo a profondità 0 seguito da una keyword di
 * statement ("declare @a int\nupdate dbo.T set …" sono DUE statement anche senza ';').
 * Così una SELECT di un'istruzione PRECEDENTE non inquina le colonne dello statement
 * corrente (es. "update ... set CAMPO" non antepone il nome tabella a un campo che
 * è univoco NEL SUO statement ma condiviso con le tabelle di prima).
 */
export function findSqlStatementStarts(text: string): number[] {
  const starts = [0]
  let i = 0
  const n = text.length
  let depth = 0
  while (i < n) {
    const ch = text[i]
    if (ch === "'" || ch === '"') {
      i = skipSqlString(text, i)
      continue
    }
    if (ch === '-' && text[i + 1] === '-') {
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === '(') {
      depth += 1
      i++
      continue
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1)
      i++
      continue
    }
    if (ch === ';') {
      starts.push(i + 1)
      i++
      continue
    }
    if (ch === '\n' && depth === 0) {
      // la riga successiva (dopo spazi/tab) inizia con una keyword di statement → nuovo statement
      let j = i + 1
      while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) j++
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(j, j + 40))
      if (word && SQL_STATEMENT_STARTERS.has(word[0].toUpperCase())) {
        // "SET" a inizio riga NON rompe un UPDATE scritto su più righe:
        // "update dbo.T\nset col = …" è UN solo statement.
        const prevChunk = text.slice(starts[starts.length - 1], j)
        const setContinuesUpdate =
          word[0].toUpperCase() === 'SET' && /\bUPDATE\b/i.test(prevChunk)
        if (!setContinuesUpdate) {
          starts.push(j)
          i = j
          continue
        }
      }
    }
    i++
  }
  return starts
}

/** Range dello statement (tra ';') che contiene l'offset. */
export function statementRangeAt(text: string, offset: number): { start: number; end: number } {
  const starts = findSqlStatementStarts(text)
  let start = 0
  for (const s of starts) {
    if (s <= offset) start = s
    else break
  }
  let end = text.length
  for (const s of starts) {
    if (s > start) {
      end = s
      break
    }
  }
  return { start, end }
}

/** Indice dello statement (in `starts`) che contiene l'offset. */
export function statementIndexAt(starts: number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  let res = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] <= offset) {
      res = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return res
}

export interface StatementTableRef {
  tableName: string
  alias: string | null
  /**
   * Keyword che ha introdotto il riferimento: 'from' | 'join' | 'into' | 'update' | 'table'.
   *
   * Serve a distinguere le SORGENTI di uno statement dal suo BERSAGLIO: "SELECT … INTO #tmpX"
   * elenca #tmpX come riferimento, ma non è una tabella da cui leggere le colonne — usarla come
   * proprietario faceva proporre "[#tmpX].COLONNA" già dentro lo stesso statement (segnalazione
   * utente: "mi scrive #tmpEsequi.colonna").
   */
  kind?: 'from' | 'join' | 'into' | 'update' | 'table'
}

/** Parole riservate SQL: mai usate come alias di tabella né come identificatori senza parentesi. */
const SQL_RESERVED = new Set([
  // JOIN / clausole
  'inner', 'left', 'right', 'cross', 'full', 'outer', 'join', 'on', 'where', 'and', 'or', 'not',
  'group', 'order', 'by', 'having', 'union', 'all', 'select', 'from', 'update', 'delete', 'insert',
  'into', 'set', 'values', 'as', 'with', 'option', 'for', 'when', 'then', 'else', 'end', 'case',
  'in', 'is', 'like', 'between', 'exists', 'top', 'distinct', 'apply', 'using', 'index', 'table',
  'go', 'limit', 'offset', 'fetch', 'over', 'partition', 'return', 'output', 'exec', 'execute',
  // parole riservate T-SQL comuni
  'user', 'primary', 'foreign', 'key', 'references', 'check', 'constraint', 'default', 'identity',
  'procedure', 'view', 'trigger', 'function', 'database', 'schema', 'transaction', 'commit',
  'rollback', 'save', 'goto', 'declare', 'print', 'if', 'else', 'while', 'break', 'continue',
  'waitfor', 'raiserror', 'throw', 'try', 'catch', 'cast', 'convert', 'null', 'true', 'false',
  'asc', 'desc', 'open', 'close', 'cursor', 'fetch', 'grant', 'revoke', 'deny', 'use', 'backup',
  'restore', 'kill', 'read', 'write', 'of', 'any', 'some', 'create', 'alter', 'drop', 'truncate',
  'begin', 'merge', 'row', 'rows', 'range', 'identity', 'noexpand', 'pivot', 'unpivot', 'revert',
  'cube', 'rollup', 'sys', 'rule', 'audit', 'contains', 'containstable', 'freetext', 'freetexttable',
  'bulk',
  // parole riservate ufficiali (elenco Microsoft) mancanti sopra
  'add', 'authorization', 'browse', 'cascade', 'checkpoint', 'clustered', 'collate', 'column',
  'compute', 'current', 'current_date', 'current_time', 'current_timestamp', 'current_user',
  'database', 'dbcc', 'deallocate', 'disk', 'distributed', 'double', 'dump', 'errlvl', 'escape',
  'except', 'exit', 'external', 'file', 'fillfactor', 'holdlock', 'identity_insert', 'identitycol',
  'intersect', 'lineno', 'load', 'national', 'nocheck', 'nonclustered', 'offsets', 'opendatasource',
  'openquery', 'openrowset', 'openxml', 'percent', 'plan', 'precision', 'proc', 'public', 'readtext',
  'reconfigure', 'replication', 'restrict', 'rowcount', 'rowguidcol', 'securityaudit', 'session_user',
  'setuser', 'shutdown', 'statistics', 'system_user', 'tablesample', 'textsize', 'to', 'tran',
  'try_convert', 'tsequal', 'updatetext', 'varying', 'writetext', 'openjson', 'generate_series',
])

export function isSqlReserved(word: string): boolean {
  return SQL_RESERVED.has(word.toLowerCase())
}

/** Trova la parola chiave SELECT a partire da un offset (ignorando i commenti). */
function searchSelectKeyword(text: string, from: number): number {
  const re = /\bSELECT\b/i
  let searchFrom = from
  // salta eventuali commenti -- tra nome tabella e SELECT
  for (;;) {
    const m = re.exec(text.slice(searchFrom))
    if (!m) return -1
    const at = searchFrom + m.index
    const lineStart = text.lastIndexOf('\n', at - 1) + 1
    const linePrefix = text.slice(lineStart, at)
    if (linePrefix.trimStart().startsWith('--')) {
      searchFrom = text.indexOf('\n', at)
      if (searchFrom === -1) return -1
      continue
    }
    return at
  }
}

/** Ordina i suggerimenti Monaco: rank minore = prima (sortText ascendente, 5 cifre). */
/**
 * insertText corretto rispetto al segno già digitato:
 *  - "#" (tabelle temporanee): il segno resta FUORI dal range della parola → va tolto dall'insert,
 *    altrimenti si ottiene "##tmpRows";
 *  - "@" e "@@" (variabili, @@ROWCOUNT, funzioni di sistema): il segno fa parte della parola, quindi
 *    l'insertText lo deve CONTENERE — togliendolo si otteneva "ROWCOUNT"/"pippo" (segnalazione utente).
 */
export function insertSenzaSegnoLocale(prefix: string, insertText: string): string {
  const locale = /(#+)\s*$/.exec(prefix)
  if (locale && insertText.startsWith(locale[1])) return insertText.slice(locale[1].length)
  return insertText
}

export function completionSortText(rank: number): string {
  return String(rank).padStart(5, '0')
}

/**
 * filterText per l'item di espansione '*': quando il cursore è DOPO l'asterisco,
 * Monaco filtra col testo tra '*' e cursore; restituiamo lo stesso testo per
 * garantire il match (altrimenti l'item sparisce dal widget).
 */
export function starFilterText(stmtText: string, starOffset: number, cursorRel: number): string | undefined {
  return cursorRel > starOffset ? stmtText.slice(starOffset, cursorRel) : undefined
}

// ---------- Colore delle tab in base al database ----------

const DB_TAB_COLORS = [
  '#f59e0b',
  '#38bdf8',
  '#34d399',
  '#a78bfa',
  '#fb7185',
  '#2dd4bf',
  '#fb923c',
  '#a3e635',
  '#22d3ee',
  '#e879f9',
  '#facc15',
  '#818cf8',
]

/** Palette dei colori disponibili (per il selettore colore dei database). */
export const dbColorPalette = DB_TAB_COLORS

/**
 * Colore stabile della tab in base al nome del database associato;
 * se esiste un colore personalizzato (override) vince quello.
 */
export function dbTabColor(dbName: string, overrides?: Record<string, string>): string {
  const custom = overrides?.[dbName]
  if (custom) return custom
  let h = 0
  for (let i = 0; i < dbName.length; i++) h = (h * 31 + dbName.charCodeAt(i)) >>> 0
  return DB_TAB_COLORS[h % DB_TAB_COLORS.length]
}

// ---------- Raggruppamento tabelle per prefisso ----------

export interface TableGroup {
  key: string
  label: string
  tables: TableInfo[]
}

/**
 * Raggruppa le tabelle per prefisso del nome (parte prima del primo underscore):
 * BCKUP_UDC e BCKUP_ARTICOLI → gruppo "BCKUP", DAT_* → "DAT", MAG_* → "MAG", ...
 * Le tabelle senza underscore finiscono nel gruppo "Varie". Case-insensitive.
 */
export function groupTablesByPrefix(tables: TableInfo[]): TableGroup[] {
  /**
   * Con tabelle distribuite su PIÙ SCHEMI (es. AdventureWorks: Sales/Person/Production/Purchasing/
   * HumanResources) il raggruppamento utile è per SCHEMA, come in SSMS: per prefisso del nome si
   * finiva con un unico gruppo "Varie" da 71 tabelle (visto provando AdventureWorks2019). Sui database
   * con tutte le tabelle in dbo resta il raggruppamento per prefisso (DAT_, MAG_, …).
   */
  const schemi = new Set(tables.map(t => (t.schema || 'dbo').toLowerCase()))
  const perSchema = schemi.size > 1
  const map = new Map<string, TableGroup>()
  for (const t of tables) {
    const raw = perSchema
      ? t.schema || 'dbo'
      : t.name.includes('_')
        ? t.name.split('_')[0]
        : 'Varie'
    const key = raw.toLowerCase()
    let g = map.get(key)
    if (!g) {
      g = { key, label: raw, tables: [] }
      map.set(key, g)
    }
    g.tables.push(t)
  }
  return [...map.values()]
    .map(g => ({ ...g, tables: [...g.tables].sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => {
      if (a.label === 'Varie') return 1
      if (b.label === 'Varie') return -1
      return a.label.localeCompare(b.label)
    })
}

// ---------- Risoluzione token → tabella/colonna (hover) ----------

export interface ResolvedToken {
  kind: 'table' | 'column'
  table: TableInfo
  column: ColumnInfo | null
  /** Proprietari (per colonne ambigue: presenti in più tabelle). */
  owners: { table: TableInfo; alias: string | null }[]
}

/**
 * Risolve l'identificatore che contiene l'offset: nome tabella, colonna (qualificata
 * con alias/tabella o univoca nel DB/statement). Restituisce null per parole chiave
 * e identificatori sconosciuti.
 */
export function resolveTokenAt(text: string, offset: number, summary: DatabaseSummary): ResolvedToken | null {
  const tokens = tokenizeSql(text)
  const idx = tokens.findIndex(t => t.start <= offset && offset < t.end)
  if (idx === -1) return null
  const tok = tokens[idx]

  const tableByLower = new Map<string, TableInfo>()
  const tableByKey = new Map<string, TableInfo>()
  for (const t of summary.tables) {
    tableByLower.set(t.name.toLowerCase(), t)
    tableByKey.set(`${t.schema}.${t.name}`.toLowerCase(), t)
  }
  const colOwners = new Map<string, TableInfo[]>()
  for (const t of summary.tables) {
    for (const c of t.columns ?? []) {
      const lower = c.name.toLowerCase()
      const list = colOwners.get(lower)
      if (list) list.push(t)
      else colOwners.set(lower, [t])
    }
  }

  // alias e scope dello statement contenente il token
  const starts = findSqlStatementStarts(text)
  const stmtIdx = statementIndexAt(starts, offset)
  const stmtStart = starts[stmtIdx]
  const stmtEnd = stmtIdx + 1 < starts.length ? starts[stmtIdx + 1] : text.length
  const aliasMap = new Map<string, string>()
  const scopeKeys = new Set<string>()
  for (const r of extractStatementTableRefs(text.slice(stmtStart, stmtEnd))) {
    const t = tableByLower.get(r.tableName.toLowerCase())
    if (!t) continue
    const key = `${t.schema}.${t.name}`.toLowerCase()
    scopeKeys.add(key)
    aliasMap.set((r.alias ?? r.tableName).toLowerCase(), key)
  }

  const columnOf = (table: TableInfo): ColumnInfo | null =>
    table.columns?.find(c => c.name.toLowerCase() === tok.lower) ?? null

  if (tok.qualified && tok.qualifier) {
    const ownerKey = aliasMap.get(tok.qualifier.toLowerCase())
    if (ownerKey) {
      const table = tableByKey.get(ownerKey)
      if (table) {
        const column = columnOf(table)
        if (column) return { kind: 'column', table, column, owners: [{ table, alias: tok.qualifier }] }
      }
    }
    const tbl = tableByLower.get(tok.lower)
    if (tbl) return { kind: 'table', table: tbl, column: null, owners: [] }
  }

  const table = tableByLower.get(tok.lower)
  if (table) return { kind: 'table', table, column: null, owners: [] }

  const owners = colOwners.get(tok.lower)
  if (owners && owners.length > 0) {
    const inScope = owners.filter(t => scopeKeys.has(`${t.schema}.${t.name}`.toLowerCase()))
    const picked = inScope.length === 1 ? inScope : owners
    const first = picked[0]
    const ownerList = picked.map(t => ({ table: t, alias: null }))
    return { kind: 'column', table: first, column: columnOf(first), owners: ownerList }
  }

  return null
}

/** Markdown informativo per hover e documentazione dei suggerimenti: tipo, flag, descrizione e proprietà estese. */
/** Descrizione (proprietà estesa MS_Description) da una lista di proprietà, se presente. */
function msDescription(props: { name: string; value: string }[] | null | undefined): string | null {
  const p = props?.find(x => x.name === 'MS_Description')
  return p ? p.value : null
}

/**
 * True se il tipo di una funzione è TABELLARE (usabile come sorgente in FROM/JOIN/APPLY).
 * Accetta sia i codici brevi di sys.objects.type ('IF' inline, 'TF' table-valued)
 * sia i type_desc del backend ('SQL_INLINE_TABLE_VALUED_FUNCTION',
 * 'SQL_TABLE_VALUED_FUNCTION', 'CLR_TABLE_VALUED_FUNCTION'…): il backend manda i
 * type_desc, quindi confrontare solo 'IF'/'TF' faceva trattare TUTTE le funzioni come
 * scalari → le funzioni tabellari non comparivano dopo FROM/JOIN (bug utente).
 */
export function isTableValuedFunctionType(type: string | null | undefined): boolean {
  const t = (type ?? '').trim().toUpperCase()
  if (t === '') return false
  if (t === 'IF' || t === 'TF') return true
  return t.includes('TABLE_VALUED') || t.includes('TABLE VALUED')
}

/**
 * Separa le funzioni utente del database per tipo d'uso:
 * - `scalars` (FN/SQL_SCALAR_FUNCTION e tipi sconosciuti): usabili nelle ESPRESSIONI;
 * - `tableValued` (IF/TF e varianti SQL_/CLR_): usabili SOLO come sorgente (FROM/JOIN/APPLY).
 */
export function splitUserFunctions(functions: FunctionInfo[]): { scalars: FunctionInfo[]; tableValued: FunctionInfo[] } {
  const scalars: FunctionInfo[] = []
  const tableValued: FunctionInfo[] = []
  for (const f of functions) {
    if (isTableValuedFunctionType(f.type)) tableValued.push(f)
    else scalars.push(f)
  }
  return { scalars, tableValued }
}

/**
 * Documentazione markdown per tooltip/autocompletamento: layout curato a sezioni
 * (intestazione, tabella riassuntiva, descrizione, proprietà estese) invece del
 * testo piatto di prima.
 */
export function columnInfoMarkdown(table: TableInfo, column: ColumnInfo | null, owners?: ResolvedToken['owners']): string {
  const lines: string[] = []
  if (column) {
    const size = column.maxLength ? `(${column.maxLength})` : ''
    const flags = [
      column.isNullable ? 'NULL' : 'NOT NULL',
      column.isIdentity ? 'IDENTITY' : null,
      column.isComputed ? 'COMPUTED' : null,
    ]
      .filter(Boolean)
      .join(' · ')
    lines.push(`**📄 ${column.name}** — \`${column.dataType}${size}\` · ${flags}`)
    lines.push('')
    lines.push('| | |')
    lines.push('| --- | --- |')
    lines.push(`| **Tabella** | \`${table.schema}.${table.name}\` |`)
    if (column.isIdentity) lines.push('| **Identity** | Sì |')
    if (column.isComputed) lines.push('| **Calcolata** | Sì |')
    if (owners && owners.length > 1) {
      lines.push(`| **Presente anche in** | ${owners.map(o => `\`${o.table.schema}.${o.table.name}\``).join(', ')} |`)
    }
    if (column.description) lines.push('', `**Descrizione:** ${column.description}`)
    const props = column.extendedProperties ?? []
    if (props.length > 0) {
      lines.push('', '**Proprietà estese:**')
      for (const p of props) lines.push(`- **${p.name}:** ${p.value}`)
    }
  } else {
    lines.push(`**🗄️ ${table.schema}.${table.name}** · *${table.columnCount} colonne*`)
    if (table.usage) {
      lines.push('')
      lines.push('| | |')
      lines.push('| --- | --- |')
      if (table.usage.rowCount > 0) lines.push(`| **Righe** | ${formatCount(table.usage.rowCount)} |`)
      if (table.usage.fkIncoming > 0) lines.push(`| **Riferimenti** | ${table.usage.fkIncoming} |`)
      if (table.usage.fkOutgoing > 0) lines.push(`| **JOIN** | ${table.usage.fkOutgoing} |`)
      if (table.usage.dependencyCount > 0) lines.push(`| **Dipendenze** | ${table.usage.dependencyCount} |`)
    }
    const desc = msDescription(table.extendedProperties)
    if (desc) lines.push('', `**Descrizione:** ${desc}`)
    const props = (table.extendedProperties ?? []).filter(p => p.name !== 'MS_Description')
    if (props.length > 0) {
      lines.push('', '**Proprietà estese:**')
      for (const p of props) lines.push(`- **${p.name}:** ${p.value}`)
    }
  }
  return lines.join('\n')
}

// ---------- Select-list: colonne suggeribili ed espansione "*" ----------

export interface SelectListColumn {
  name: string
  dataType: string
  isNullable: boolean
  isIdentity: boolean
  ownerLabel: string
  shared: boolean
  /** Markdown con descrizione e proprietà estese (per il widget suggerimenti). */
  documentation: string
  /** True se la colonna è coinvolta in una foreign key (chiave usata nei JOIN). */
  isFk: boolean
  /** Testo da inserire: qualificato (alias.tabella.col) se il nome è condiviso tra più tabelle. */
  insertText: string
}

export interface SelectListSuggestions {
  /** Testo con tutti i campi dello statement (null se nessuna tabella referenziata). */
  starText: string | null
  starCount: number
  /** Offset dell'asterisco dentro stmtText; -1 = nessun '*': il testo va inserito al cursore. */
  starOffset: number
  /** Colonne suggeribili singolarmente (escluse quelle già scritte nella select-list). */
  columns: SelectListColumn[]
}

/** Voce mirata per la GROUP BY. */
export interface GroupBySuggestion {
  /** Testo mostrato nel popup. */
  label: string
  /** Testo inserito (espressione o colonna). */
  insertText: string
  /** 'select' = espressione della select-list NON aggregata: è quella che deve stare nella GROUP BY. */
  origine: 'select' | 'altra'
  /** Riga di dettaglio nel popup. */
  detail: string
}

/** Funzioni di aggregazione T-SQL: se una voce della select-list le contiene non va in GROUP BY. */
const AGGREGATI = /\b(SUM|COUNT|COUNT_BIG|AVG|MIN|MAX|STRING_AGG|STDEV|STDEVP|VAR|VARP|CHECKSUM_AGG|GROUPING|GROUPING_ID|APPROX_COUNT_DISTINCT)\s*\(/i

/**
 * AIUTO MIRATO PER LA GROUP BY (richiesta utente: "quando si fa la group by che sia più mirato").
 *
 * Restituisce le espressioni della SELECT che NON contengono un aggregato, cioè quelle che per
 * forza devono comparire nella GROUP BY di T-SQL, nell'ordine in cui compaiono nella select-list e
 * senza quelle già scritte dopo "GROUP BY". Il chiamante le mette PRIMA delle altre colonne.
 *
 * Note di T-SQL:
 *  - l'alias della select-list NON è utilizzabile nella GROUP BY ("AS totale" va tolto);
 *  - un'espressione con un aggregato dentro (es. "COALESCE(SUM(x), 0)") non è raggruppabile;
 *  - le posizioni (GROUP BY 1) non le proponiamo: qui il suggerimento sono i nomi veri.
 */
export function buildGroupBySuggestions(stmtText: string, stmtBefore: string): GroupBySuggestion[] {
  // fine della select-list: il primo FROM di primo livello dopo il SELECT
  const selectStart = (() => {
    const m = /\bSELECT\b/gi
    let last = -1
    for (const x of stmtText.matchAll(m)) last = x.index ?? last
    return last
  })()
  if (selectStart < 0) return []
  let depth = 0
  let selectEnd = stmtText.length
  for (let i = selectStart; i < stmtText.length; i++) {
    const ch = stmtText[i]
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && /[A-Za-z_]/.test(ch) && /\bFROM\b/i.test(stmtText.slice(i, i + 5))) {
      selectEnd = i
      break
    }
  }
  const lista = stmtText.slice(selectStart + 'SELECT'.length, selectEnd)
  // voci di primo livello (virgole fuori dalle parentesi)
  const voci: string[] = []
  let prof = 0
  let acc = ''
  for (const ch of lista) {
    if (ch === '(') prof++
    else if (ch === ')') prof = Math.max(0, prof - 1)
    if (ch === ',' && prof === 0) {
      voci.push(acc)
      acc = ''
      continue
    }
    acc += ch
  }
  voci.push(acc)

  // già scritte nella GROUP BY corrente (per non riproporle)
  const gia = new Set<string>()
  const gb = /\bGROUP\s+BY\b([\s\S]*)$/i.exec(stmtBefore)
  if (gb) {
    for (const m of gb[1].matchAll(/\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_.]*/g)) {
      gia.add(m[0].replace(/[\[\]]/g, '').toLowerCase())
    }
  }

  const out: GroupBySuggestion[] = []
  const visti = new Set<string>()
  for (const voce of voci) {
    // via il commento in coda e l'eventuale "AS alias" (nella GROUP BY l'alias non vale)
    let testo = voce.replace(/--[^\n]*$/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim()
    if (!testo) continue
    if (AGGREGATI.test(testo)) continue
    testo = testo.replace(/\s+AS\s+(?:\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)\s*$/i, '').trim()
    if (!testo || testo === '*' || /[?]/.test(testo)) continue
    // "TOP 10 DISTINCT X.ID": si tolgono TUTTI i prefissi (in qualsiasi ordine), tenendo la colonna
    for (;;) {
      const prima = testo
      testo = testo
        .replace(/^(?:DISTINCT|ALL|TOP\s*\(?\s*\d+\s*\)?(?:\s+PERCENT)?(?:\s+WITH\s+TIES)?)\s+/i, '')
        .trim()
      if (testo === prima) break
    }
    const chiave = testo.toLowerCase()
    if (!testo || visti.has(chiave)) continue
    if (gia.has(chiave)) continue
    // se la GROUP BY contiene già UNA delle colonne dell'espressione, la salto: sarebbe un doppione
    const colonne = [...testo.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].map(m => m[0].toLowerCase())
    if (colonne.some(c => gia.has(c)) && colonne.length === 1) continue
    visti.add(chiave)
    out.push({
      label: testo,
      insertText: testo,
      origine: 'select',
      detail: 'select-list (non aggregata) · deve stare nella GROUP BY',
    })
  }
  return out
}

/**
 * Testo da inserire per riempire la GROUP BY con tutte le espressioni non aggregate della select-list
 * non ancora presenti (è la voce "aiuto" del popup). Vuoto se non c'è nulla da aggiungere.
 */
export function groupByAllText(voci: GroupBySuggestion[]): string {
  const colonne = voci.filter(v => v.origine === 'select').map(v => v.insertText)
  return [...new Set(colonne)].join(', ')
}

/**
 * Calcola i suggerimenti per la select-list di uno statement:
 * colonne delle tabelle referenziate (anche dopo il cursore), deduplicate,
 * con l'eventuale testo di espansione dell'asterisco. L'asterisco viene cercato
 * in TUTTA la select-list (prima di FROM), quindi il suggerimento "tutti i campi"
 * compare con Ctrl+Spazio sia prima che dopo il cursore.
 */
export function buildSelectListSuggestions(
  stmtText: string,
  stmtBefore: string,
  summary: DatabaseSummary,
): SelectListSuggestions {
  const usedCols = new Set<string>()
  const selMatch = /\bSELECT\b/i.exec(stmtBefore)
  if (selMatch) {
    for (const m of stmtBefore
      .slice(selMatch.index + selMatch[0].length)
      .matchAll(/\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*/g)) {
      usedCols.add(m[0].replace(/[\[\]]/g, '').toLowerCase())
    }
  }

  const refTables = dedupRefs(statementSourceTables(stmtText, summary))

  /** Proprietari (tabella+alias) di ogni colonna, per decidere se qualificarla. */
  const colOwners = new Map<string, ColOwner[]>()
  for (const { r, table } of refTables) {
    for (const c of table.columns ?? []) {
      const lower = c.name.toLowerCase()
      const owner: ColOwner = { table, alias: r.alias ?? null }
      const list = colOwners.get(lower)
      if (list) list.push(owner)
      else colOwners.set(lower, [owner])
    }
  }
  /** True se la colonna di quel nome va qualificata (nome tabella/alias davanti). */
  const condivisa = (colName: string): boolean =>
    colonnaCondivisa(colOwners.get(colName.toLowerCase()) ?? [])

  let starText: string | null = null
  let starCount = 0
  let starOffset = -1
  // il '*' deve comparire con Ctrl+Spazio PRIMA, SUL o DOPO il cursore:
  // cerca il primo asterisco "usabile" in tutta la select-list (prima di FROM)
  const starSelMatch = /\bSELECT\b/i.exec(stmtText)
  const selectListStart = starSelMatch ? starSelMatch.index + starSelMatch[0].length : 0
  const fromRel = /\bFROM\b/i.exec(stmtText.slice(selectListStart))
  const selectListEnd = fromRel ? selectListStart + fromRel.index : stmtText.length
  let starIdx = -1
  for (let i = selectListStart; i < selectListEnd && i < stmtText.length; i++) {
    if (stmtText[i] === '*' && (i === 0 || stmtText[i - 1] !== '(')) {
      starIdx = i
      break
    }
  }
  const starUsable = starIdx !== -1
  if (starUsable) starOffset = starIdx
  // "tutti i campi": proposto SEMPRE nella select-list (con '*' lo sostituisce,
  // senza '*' inserisce tutti i campi al cursore), escludendo quelli già scritti
  {
    // un nome può comparire una sola volta (niente doppioni se lo statement cita due volte
    // la stessa tabella): la qualifica si decide su TUTTE le tabelle in scope
    const parts: string[] = []
    const visti = new Set<string>()
    for (const { r, table } of refTables) {
      const alias = r.alias ?? table.name
      for (const c of table.columns ?? []) {
        if (usedCols.has(c.name.toLowerCase())) continue
        const testo = condivisa(c.name) ? `${sqlIdent(alias)}.${sqlIdent(c.name)}` : sqlIdent(c.name)
        if (visti.has(testo)) continue
        visti.add(testo)
        parts.push(testo)
      }
    }
    if (parts.length > 0) {
      starText = parts.join(', ')
      starCount = parts.length
    }
  }

  const colMap = new Map<string, { c: ColumnInfo; owners: { key: string; label: string; table: TableInfo }[] }>()
  for (const { r, table } of refTables) {
    for (const c of table.columns ?? []) {
      const lower = c.name.toLowerCase()
      if (usedCols.has(lower)) continue
      let entry = colMap.get(lower)
      if (!entry) {
        entry = { c, owners: [] }
        colMap.set(lower, entry)
      }
      const key = `${table.schema}.${table.name}#${r.alias ?? ''}`
      if (!entry.owners.some(o => o.key === key)) {
        entry.owners.push({ key, label: r.alias ?? table.name, table })
      }
    }
  }
  const columns: SelectListColumn[] = []
  const fkCols = fkColumnNames(summary.foreignKeys)
  for (const [, entry] of colMap) {
    // qualifica solo se la colonna è davvero ambigua (due tabelle diverse, o un self-join)
    const shared = condivisa(entry.c.name)
    columns.push({
      name: entry.c.name,
      dataType: entry.c.dataType,
      isNullable: entry.c.isNullable,
      isIdentity: entry.c.isIdentity,
      ownerLabel: shared
        ? [...new Set(entry.owners.map(o => o.label))].join(', ')
        : entry.owners[0].label,
      shared,
      documentation: columnInfoMarkdown(
        entry.owners[0].table,
        entry.c,
        entry.owners.map(o => ({ table: o.table, alias: null })),
      ),
      isFk: fkCols.has(entry.c.name.toLowerCase()),
      // colonna condivisa tra più tabelle: insert qualificato per non essere ambigua
      insertText: shared
        ? `${sqlIdent(entry.owners[0].label)}.${sqlIdent(entry.c.name)}`
        : sqlIdent(entry.c.name),
    })
  }
  // Colonne coinvolte in FK (chiavi) prima delle altre: sono quelle usate nei JOIN reali
  columns.sort((a, b) => (b.isFk ? 1 : 0) - (a.isFk ? 1 : 0))
  return { starText, starCount, starOffset, columns }
}

/**
 * Colonne di TUTTO lo schema il cui nome CONTIENE il frammento digitato (non solo all'inizio):
 * serve nella select-list quando non c'è ancora una tabella da cui prendere i campi (la FROM non
 * è stata scritta): così scrivendo "fefo" esce RIG_REVFEFO_VNA anche senza sapere di che tabella è.
 */
export function columnsByFragment(
  summary: DatabaseSummary,
  frammento: string,
  max = 25,
): { name: string; tableLabel: string; dataType: string; isNullable: boolean }[] {
  const f = frammento.trim().toLowerCase()
  if (f.length < 2) return []
  const out: { name: string; tableLabel: string; dataType: string; isNullable: boolean }[] = []
  for (const t of summary.tables) {
    for (const c of t.columns ?? []) {
      if (!c.name.toLowerCase().includes(f)) continue
      out.push({ name: c.name, tableLabel: `${t.schema}.${t.name}`, dataType: c.dataType, isNullable: c.isNullable })
      if (out.length >= max) return out
    }
  }
  return out
}

/**
 * Colonne della select-list filtrate per affinità con la parola digitata e ordinate
 * per punteggio. Il boost FK (+150) si applica SOLO alle colonne che matchano già:
 * digitando "uso" non devono comparire le chiavi estranee che non contengono "uso".
 */
export function rankSelectListForTyped(
  columns: SelectListColumn[],
  typedWord: string,
): { col: SelectListColumn; score: number }[] {
  return columns
    .map(col => ({ col, base: columnMatchScore(typedWord, col.name) }))
    .filter(x => x.base > 0)
    .map(x => ({ col: x.col, score: x.base + (x.col.isFk ? 150 : 0) }))
    .sort((a, b) => b.score - a.score)
}

// ---------- Parametri EXEC ----------

/** Parametri di una procedura non ancora digitati nel testo dopo il nome (afterProc). */
export function filterUnusedParams(parameters: ProcParamInfo[], afterProc: string): ProcParamInfo[] {
  const used = new Set([...afterProc.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1].toLowerCase()))
  return parameters.filter(p => !used.has(p.name.toLowerCase()))
}

/**
 * Dichiarazioni DECLARE delle variabili per i parametri OUTPUT: una per riga, con il tipo completo
 * ("DECLARE @connString nvarchar(max);"). Da premettere allo script EXEC (intellisense e menu).
 */
export function outputParamDeclarations(parameters: ProcParamInfo[]): string {
  return parameters
    .filter(p => p.mode === 'OUTPUT')
    .map(p => `DECLARE @${p.name} ${(p.dataType || 'sql_variant').trim()};`)
    .join('\n')
}

/** Snippet "tutti i parametri": IN → @p1=${1:default} (tab-stop con default se noto), OUTPUT → @nome = @nome OUTPUT. */
export function buildExecParamSnippet(parameters: ProcParamInfo[]): string {
  return parameters
    .map((par, i) => {
      if (par.mode === 'OUTPUT') return `@${par.name} = @${par.name} OUTPUT`
      const def = par.defaultValue
      return def !== undefined && def !== null && def !== '' ? `@${par.name}=\${${i + 1}:${def}}` : `@${par.name}=\${${i + 1}}`
    })
    .join(', ')
}

// ---------- Definizioni oggetti (Create or Alter) ----------

/**
 * Normalizza l'icona/simbolo/emoji di una tab: spazi compattati, trim, massimo 4
 * code point (un'emoji composta come "⚠️" resta integra); vuota → undefined.
 */
export function normalizeTabIcon(value: string | null | undefined): string | undefined {
  const t = (value ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return undefined
  return Array.from(t).slice(0, 4).join('')
}

/** Icone proposte nel selettore della tab (l'utente può comunque scriverne una sua). */
export const TAB_ICON_PRESETS = [
  '⭐',
  '🔥',
  '✅',
  '⚠️',
  '🐞',
  '🐉',
  '🚀',
  '📝',
  '📊',
  '🔎',
  '💡',
  '🧪',
  '🧩',
  '🛠️',
  '📌',
  '🐢',
] as const

/**
 * Prepara una definizione per la modifica: "CREATE PROCEDURE ..." o "ALTER PROCEDURE ..."
 * → "CREATE OR ALTER PROCEDURE ..." (eseguibile anche su un oggetto esistente).
 * "CREATE OR ALTER ..." resta invariato; se non inizia con CREATE/ALTER, testo invariato.
 * Prima dell'intestazione salta BOM, spazi e commenti iniziali (riga o a blocco), così
 * "Modifica" apre SEMPRE in CREATE OR ALTER anche se la definizione non parte
 * letteralmente con CREATE/ALTER.
 *
 * I commenti iniziali si conservano COSÌ COME SONO, spazi e righe vuote comprese
 * (nel DB reale gli header sono fatti di più commenti a blocco separati da righe vuote),
 * e l'istruzione viene sempre portata su una RIGA NUOVA: senza questo, un header
 * "/* note *\/" finiva attaccato all'istruzione ("/* note *\/CREATE OR ALTER ...").
 */
export function toCreateOrAlterStatement(definition: string): string {
  const start = definition.charCodeAt(0) === 0xfeff ? 1 : 0
  const n = definition.length
  let i = start
  // fine dell'ultimo commento iniziale trovato (-1 = nessun commento)
  let lastCommentEnd = -1
  for (;;) {
    // spazi e righe vuote: non si perdono, restano nel prefisso (slice più sotto)
    while (i < n && (definition[i] === ' ' || definition[i] === '\t' || definition[i] === '\n' || definition[i] === '\r')) i += 1
    const ch = definition[i]
    if (ch === '-' && definition[i + 1] === '-') {
      const eol = definition.indexOf('\n', i + 2)
      i = eol === -1 ? n : eol + 1
      lastCommentEnd = i
      continue
    }
    if (ch === '/' && definition[i + 1] === '*') {
      const close = definition.indexOf('*/', i + 2)
      i = close === -1 ? n : close + 2
      lastCommentEnd = i
      continue
    }
    break
  }
  const head = definition.slice(i)
  const m = /^(?:CREATE|ALTER)\s+(?:OR\s+ALTER\s+)?/i.exec(head)
  if (!m) return definition
  // prefisso = commenti iniziali (e le righe vuote fra loro) copiati IDENTICI dal testo
  // originale; `between` è lo spazio rimasto fra l'ultimo commento e l'istruzione:
  // se contiene già un a capo si tiene così com'è, altrimenti se ne aggiunge uno, così
  // CREATE OR ALTER non finisce mai attaccato al commento.
  const prefix = lastCommentEnd === -1 ? '' : definition.slice(start, lastCommentEnd)
  const between = lastCommentEnd === -1 ? '' : definition.slice(lastCommentEnd, i)
  const sep = prefix.length === 0 ? '' : /[\r\n]/.test(between) ? between : '\n'
  return prefix + sep + 'CREATE OR ALTER ' + head.slice(m[0].length)
}

/** Parole chiave che non possono essere alias di tabella: se seguono il nome, la tabella non ha alias. */
const TABLE_ALIAS_BLOCK =
  'JOIN|INNER|LEFT|RIGHT|CROSS|FULL|OUTER|ON|WHERE|AND|OR|NOT|GROUP|ORDER|BY|HAVING|UNION|ALL|' +
  'SET|VALUES|INTO|FROM|UPDATE|DELETE|INSERT|SELECT|GO|WITH|WHEN|THEN|ELSE|END|CASE|IN|IS|' +
  'LIKE|BETWEEN|EXISTS|TOP|DISTINCT|USE|EXEC|EXECUTE|RETURN|MERGE|TRUNCATE|TABLE|AS|' +
  'APPLY|PIVOT|UNPIVOT|FOR|COLLATE|EXCEPT|INTERSECT|OUTPUT|OPTION|OVER|PARTITION|ROW_NUMBER|' +
  'RANK|DENSE_RANK|NTILE|LAG|LEAD|OFFSET|FETCH|NOCOUNT|RECOMPILE|TABLESAMPLE|BACKUP|RESTORE|' +
  'GRANT|REVOKE|DENY|KILL|DBCC|CHECKPOINT|RECONFIGURE|SHUTDOWN|TRAN|TRANSACTION|COMMIT|ROLLBACK|' +
  'SAVE|DECLARE|PRINT|IF|WHILE|BREAK|CONTINUE|GOTO|WAITFOR|RAISERROR|THROW|TRY|CATCH|OPEN|CLOSE|' +
  'CURSOR|DEALLOCATE|BULK|CONTAINS|CONTAINSTABLE|FREETEXT|FREETEXTTABLE|OPENROWSET|OPENQUERY|' +
  'OPENDATASOURCE|TABLESAMPLE|INTERSECT|EXCEPT|WITHIN|ADMINISTER|ASSEMBLY|ASYMMETRIC|AUTHORIZATION|' +
  'CASCADE|CHECKPOINT|CLUSTERED|COLUMN|COMPUTE|CONSTRAINT|CURRENT|DATABASE|DEFAULT|DISK|DOUBLE|' +
  'DUMP|ERRLVL|ESCAPE|EXIT|EXTERNAL|FILE|FILLFACTOR|FOREIGN|FREETEXTTABLE|HOLDLOCK|IDENTITY|' +
  'INDEX|KEY|LINENO|LOAD|NATIONAL|NOCHECK|NONCLUSTERED|OF|OFF|OFFSETS|PERCENT|PLAN|PRECISION|' +
  'PRIMARY|PROC|PROCEDURE|PUBLIC|READ|READTEXT|REFERENCES|REPLICATION|RESTRICT|REVERT|ROWGUIDCOL|' +
  'RULE|SCHEMA|SECURITYAUDIT|SESSION_USER|SETUSER|SOME|STATISTICS|SYSTEM_USER|TEXTSIZE|TO|TSEQUAL|' +
  'UNIQUE|UPDATETEXT|USER|VARYING|VIEW|WRITETEXT|ADD|ANY|ASC|DESC|CURRENT_DATE|CURRENT_TIME|' +
  'CURRENT_TIMESTAMP|CURRENT_USER|IDENTITYCOL|IDENTITY_INSERT|ROWCOUNT|NULLIF|COALESCE|GROUPING'

/**
 * Regex condivisa per estrarre i riferimenti a tabelle (FROM/JOIN/UPDATE/INTO/TABLE):
 * il gruppo alias è preceduto da un lookahead negativo che blocca le parole chiave,
 * così "FROM a JOIN b" NON cattura JOIN come alias di a (bug che nascondeva b).
 */
const TABLE_REF_RE = new RegExp(
  '\\b(FROM|JOIN|UPDATE|INTO|TABLE)\\s+' +
    // '#'/'@' ammessi: tabelle temporanee (#temp, ##globale) e variabili tabella (@t)
    '((?:[@#][A-Za-z0-9_#]+|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*)(?:\\s*\\.\\s*(?:\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*))?)' +
    '(?:\\s+(?:AS\\s+)?(?!(?:' + TABLE_ALIAS_BLOCK + ')\\b)([A-Za-z_][A-Za-z0-9_]*))?',
  'gi',
)

/** Estrae le tabelle referenziate (FROM/JOIN/UPDATE/INTO) da un intero statement, con eventuale alias. */
export function extractStatementTableRefs(text: string): StatementTableRef[] {
  const re = TABLE_REF_RE
  const out: StatementTableRef[] = []
  for (const m of text.matchAll(re)) {
    const kind = (m[1] ?? '').toUpperCase() as 'FROM' | 'JOIN' | 'UPDATE' | 'INTO' | 'TABLE' | ''
    const parts = (m[2] ?? '').replace(/[\[\]\s]/g, '').split('.')
    const maybeAlias = m[3] ?? null
    out.push({
      tableName: parts[parts.length - 1],
      alias: maybeAlias && !isSqlReserved(maybeAlias) ? maybeAlias : null,
      kind: (kind.toLowerCase() || 'from') as StatementTableRef['kind'],
    })
  }
  return out
}

export interface ColorizedToken {
  /** Indice del token nell'array restituito da tokenizeSql. */
  index: number
  /** Chiave tabella "schema.nome" proprietaria del colore. */
  tableKey: string
  /** True se è un'occorrenza del nome della tabella (stile enfatizzato). */
  isTableName: boolean
}

/**
 * Classifica i token SQL attribuendo a ciascuno la tabella proprietaria del colore:
 * - nomi di tabella → sempre colorati (enfatizzati);
 * - riferimenti qualificati (alias.col / tabella.col) → colorati con la tabella risolta;
 * - colonne non qualificate → colorate se univoche nel DB o univoche tra le tabelle dello statement.
 */
export function colorizeSqlTokens(text: string, summary: DatabaseSummary): ColorizedToken[] {
  if (text.length > 400_000) return []
  const tokens = tokenizeSql(text)
  if (tokens.length === 0) return []
  const starts = findSqlStatementStarts(text)

  const tableByLower = new Map<string, TableInfo>()
  const tableByKey = new Map<string, TableInfo>()
  for (const t of summary.tables) {
    tableByLower.set(t.name.toLowerCase(), t)
    tableByKey.set(`${t.schema}.${t.name}`, t)
  }
  // funzioni TABELLARI (IF = inline, TF = table-valued): colorate come le tabelle
  const tvfByLower = new Map<string, FunctionInfo>()
  for (const f of summary.functions) {
    if (isTableValuedFunctionType(f.type)) tvfByLower.set(f.name.toLowerCase(), f)
  }
  const columnOwners = new Map<string, string[]>()
  for (const t of summary.tables) {
    const key = `${t.schema}.${t.name}`
    for (const c of t.columns ?? []) {
      const lower = c.name.toLowerCase()
      const list = columnOwners.get(lower)
      if (list) list.push(key)
      else columnOwners.set(lower, [key])
    }
  }

  const refCache = new Map<number, { tables: Set<string>; aliases: Map<string, string> }>()
  const refsFor = (stmtIdx: number) => {
    const cached = refCache.get(stmtIdx)
    if (cached) return cached
    const start = starts[stmtIdx]
    const end = stmtIdx + 1 < starts.length ? starts[stmtIdx + 1] : text.length
    const slice = text.slice(start, end)
    const tables = new Set<string>()
    const aliases = new Map<string, string>()
    const re = TABLE_REF_RE
    let m: RegExpExecArray | null
    while ((m = re.exec(slice)) !== null) {
      // gruppi: 1 = keyword (FROM/JOIN/INTO/…), 2 = nome, 3 = alias
      const parts = (m[2] ?? '').replace(/[\[\]\s]/g, '').split('.')
      const tableName = parts[parts.length - 1].toLowerCase()
      const table = tableByLower.get(tableName)
      if (!table) continue
      const key = `${table.schema}.${table.name}`
      tables.add(key)
      const maybeAlias = m[3] ?? null
      aliases.set(maybeAlias && !isSqlReserved(maybeAlias) ? maybeAlias.toLowerCase() : tableName, key)
    }
    refCache.set(stmtIdx, { tables, aliases })
    return refCache.get(stmtIdx)!
  }

  const stmtIndexOf = (offset: number) => {
    let lo = 0
    let hi = starts.length - 1
    let res = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (starts[mid] <= offset) {
        res = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return res
  }

  const result: ColorizedToken[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]

    if (tok.qualified && tok.qualifier) {
      const refs = refsFor(stmtIndexOf(tok.start))
      const qLower = tok.qualifier.toLowerCase()
      // colonna di una tabella temporanea ("#temp.col"): col colore della #temp
      if (qLower.startsWith('#')) {
        result.push({ index: i, tableKey: tok.qualifier, isTableName: false })
        continue
      }
      const ownerKey =
        refs.aliases.get(qLower) ??
        (tableByLower.has(qLower) ? `${tableByLower.get(qLower)!.schema}.${tableByLower.get(qLower)!.name}` : undefined)
      if (ownerKey) {
        const owner = tableByKey.get(ownerKey)
        if (owner?.columns?.some(c => c.name.toLowerCase() === tok.lower)) {
          result.push({ index: i, tableKey: ownerKey, isTableName: false })
          continue
        }
      }
      // qualificatore non risolto: se il token è un nome tabella, coloralo come tabella
      const tbl = tableByLower.get(tok.lower)
      if (tbl) {
        result.push({ index: i, tableKey: `${tbl.schema}.${tbl.name}`, isTableName: true })
        continue
      }
      // funzione tabellare qualificata (es. dbo.fn_…): colorata come le tabelle
      const fnQ = tvfByLower.get(tok.lower)
      if (fnQ) {
        result.push({ index: i, tableKey: `${fnQ.schema}.${fnQ.name}`, isTableName: true })
        continue
      }
      const single = columnOwners.get(tok.lower)
      if (single && single.length === 1) result.push({ index: i, tableKey: single[0], isTableName: false })
      continue
    }

    const table = tableByLower.get(tok.lower)
    if (table) {
      result.push({ index: i, tableKey: `${table.schema}.${table.name}`, isTableName: true })
      continue
    }

    // funzione tabellare: colorata come le tabelle (es. FROM dbo.fn_… o senza schema)
    const fn = tvfByLower.get(tok.lower)
    if (fn) {
      result.push({ index: i, tableKey: `${fn.schema}.${fn.name}`, isTableName: true })
      continue
    }

    // tabella temporanea (#temp / ##temp): colore stabile per nome
    if (tok.lower.startsWith('#')) {
      result.push({ index: i, tableKey: tok.text, isTableName: true })
      continue
    }

    const owners = columnOwners.get(tok.lower)
    if (owners) {
      if (owners.length === 1) {
        result.push({ index: i, tableKey: owners[0], isTableName: false })
      } else {
        const inScope = owners.filter(k => refsFor(stmtIndexOf(tok.start)).tables.has(k))
        if (inScope.length === 1) result.push({ index: i, tableKey: inScope[0], isTableName: false })
      }
    }
  }
  return result
}

/**
 * Costruisce la clausola ON del JOIN dalla FK: "ON (tabellaContesto.col = candidata.col)".
 * Le parentesi seguono la convenzione dominante nelle stored procedure reali (~2/3 degli ON).
 * Se un nome di colonna è univoco tra le tabelle in scope della query, il prefisso
 * con il nome della tabella viene omesso (es. "ON (UDC_UDC = MIS_UDC)"). Le parentesi
 * quadre compaiono solo quando il nome lo richiede (spazi, parole riservate, ecc.).
 */
export function buildJoinText(candidate: TableInfo, hint: JoinHint, scope: TableInfo[]): string {
  const fk = hint.fk
  const ctxTableName = hint.direction === 'out' ? fk.refTable : fk.table
  const ctxColumn = hint.direction === 'out' ? fk.refColumn : fk.column
  const candColumn = hint.direction === 'out' ? fk.column : fk.refColumn

  const ctxPart =
    columnAppearsIn(scope, ctxColumn) === 1
      ? sqlIdent(ctxColumn)
      : `${sqlIdent(ctxTableName)}.${sqlIdent(ctxColumn)}`
  const candPart =
    columnAppearsIn(scope, candColumn) === 1
      ? sqlIdent(candColumn)
      : `${sqlIdent(candidate.name)}.${sqlIdent(candColumn)}`
  return `${qualified(candidate.schema, candidate.name)} ON (${ctxPart} = ${candPart})`
}

/** Quante tabelle dello scope contengono una colonna con quel nome. */
function columnAppearsIn(scope: TableInfo[], columnName: string): number {
  const lower = columnName.toLowerCase()
  let count = 0
  for (const t of scope) {
    if (t.columns?.some(c => c.name.toLowerCase() === lower)) count += 1
  }
  return count
}

/** Voce di completamento per una relazione (JOIN) selezionabile. */
export interface JoinSuggestionItem {
  /** Testo mostrato nel widget (nome tabella + eventuale colonna della relazione). */
  label: string
  /** Dettaglio: quale FK/colonna collega. */
  detail: string
  /** Testo inserito: nome tabella oppure "tabella ON (a.x = b.y)" in posizione JOIN. */
  insertText: string
  /** Testo usato da Monaco per il filtro (nome tabella). */
  filterText: string
  /** Frequenza dei JOIN nel codice del database (per l'ordinamento dei suggerimenti col drago). */
  frequenza: number
}

/** Genera un alias breve per una tabella (iniziali delle parole, es. RUN_MISSIONI → rm). */
export function tableAlias(name: string): string {
  const parts = name
    .split(/[_\s]+/)
    .filter(Boolean)
    .map(p => p[0].toLowerCase())
  if (parts.length === 0) return name[0]?.toLowerCase() ?? 't'
  if (parts.length === 1) return (name[0] + name[1]).toLowerCase()
  return parts.join('')
}

/**
 * Costruisce le voci di completamento per una tabella candidata:
 * - in posizione JOIN, UNA voce per ogni relazione FK verso le tabelle del contesto
 *   (ognuna con la propria clausola ON), come Visual Studio che propone i casi possibili;
 * - con una sola relazione (o fuori da JOIN) una voce unica con la tabella.
 * Gli alias si usano SOLO quando servono: `useAliases` per la tabella candidata
 * (es. self-join, dove senza alias il nome sarebbe ambiguo) e `aliasedCtxTables`
 * per le tabelle del contesto che nell'editor hanno GIÀ un alias (in quel caso
 * l'ON deve riferirsi all'alias, non al nome tabella). Altrimenti l'ON usa i nomi
 * delle tabelle o la colonna nuda se non ambigua.
 */
export function buildJoinSuggestions(
  candidate: RankedTable,
  contextTableInfos: TableInfo[],
  isJoinPosition: boolean,
  useAliases = false,
  aliasedCtxTables: Set<string> = new Set(),
): JoinSuggestionItem[] {
  const t = candidate.table
  const base = qualified(t.schema, t.name)
  const candAlias = useAliases ? tableAlias(t.name) : null
  // alias per le tabelle del contesto (per qualificare l'altro lato dell'ON)
  const ctxAlias = new Map<string, string>()
  for (const ct of contextTableInfos) ctxAlias.set(`${ct.schema}.${ct.name}`, tableAlias(ct.name))
  const scope = [...contextTableInfos, t]

  if (!isJoinPosition) {
    const fkNames = new Set(candidate.hints.map(h => h.fk.name))
    return [
      {
        label: base,
        // senza relazioni (es. lista completa in un nuovo FROM) il dettaglio resta
        // vuoto così il chiamante mostra l'utilizzo reale della tabella
        detail: candidate.hints.length === 0
          ? ''
          : fkNames.size === 1 && candidate.hints.length === 1
            ? `${candidate.hints[0].fk.column} = ${candidate.hints[0].fk.refColumn}`
            : `${fkNames.size} relazioni disponibili`,
        insertText: base,
        filterText: t.name,
        frequenza: candidate.frequenzaJoin,
      },
    ]
  }

  // In posizione JOIN: PRIMA le relazioni FK dirette, poi quelle transitive (via),
  // così il suggerimento più diretto non viene sepolto sotto i join a 2 hop.
  const items: JoinSuggestionItem[] = []

  // Raggruppa gli hint per NOME del vincolo FK: le FK composite (DEST, SORG, SYNCRON)
  // generano UNA voce con tutte le coppie nell'ON (es. "ON (a = b AND c = d)").
  const byFk = new Map<string, JoinHint[]>()
  for (const h of candidate.hints) {
    const key = h.fk.name || `${h.fk.table}.${h.fk.refTable}:${h.fk.column}=${h.fk.refColumn}`
    const list = byFk.get(key)
    if (list) list.push(h)
    else byFk.set(key, [h])
  }

  for (const hints of byFk.values()) {
    const first = hints[0].fk
    const on = hints
      .map(h => {
        const fk = h.fk
        const ctxColumn = h.direction === 'out' ? fk.refColumn : fk.column
        const candColumn = h.direction === 'out' ? fk.column : fk.refColumn
        const ctxTableName = h.direction === 'out' ? fk.refTable : fk.table
        // lato contesto: l'alias si usa se richiesto (useAliases) o se la query lo usa
        // già (ctxHasAlias, altrimenti l'ON sarebbe SQL invalido)
        const ctxHasAlias = aliasedCtxTables.has(ctxTableName.toLowerCase())
        const ctxQual = useAliases || ctxHasAlias
          ? ctxAlias.get(`${fk.schema}.${ctxTableName}`) ?? sqlIdent(ctxTableName)
          : sqlIdent(ctxTableName)
        const ctxPart =
          useAliases || ctxHasAlias || columnAppearsIn(scope, ctxColumn) > 1
            ? `${ctxQual}.${sqlIdent(ctxColumn)}`
            : sqlIdent(ctxColumn)
        const candPart =
          useAliases || columnAppearsIn(scope, candColumn) > 1
            ? `${useAliases ? candAlias : sqlIdent(t.name)}.${sqlIdent(candColumn)}`
            : sqlIdent(candColumn)
        return `${ctxPart} = ${candPart}`
      })
      .join(' AND ')
    // etichetta con la prima colonna del contesto per distinguere i vincoli (DEST/SORG/SYNCRON)
    const firstCtxCol = hints[0].direction === 'out' ? first.refColumn : first.column
    items.push({
      label: byFk.size > 1 ? `${base} · via ${firstCtxCol}` : base,
      detail: `JOIN ${byFk.size > 1 ? `(${hints.length} col.) ` : ''}su ${on}`,
      insertText: useAliases ? `${base} AS ${candAlias} ON (${on})` : `${base} ON (${on})`,
      filterText: t.name,
      frequenza: candidate.frequenzaJoin,
    })
  }

  // voci transitive con chiave condivisa (es. "GESTORI_MODULI ON (GM_PIAZZOLA = BPZ_PIAZZOLA)")
  const viaPaths = candidate.viaPaths && candidate.viaPaths.length > 0
    ? candidate.viaPaths
    : candidate.viaPath
      ? [candidate.viaPath]
      : []
  for (const v of viaPaths) {
    const onText = `${sqlIdent(v.candColumn)} = ${sqlIdent(v.ctxColumn)}`
    items.push({
      label: base,
      detail: `JOIN via ${v.midTable} su ${onText}`,
      insertText: `${base} ON (${onText})`,
      filterText: t.name,
      frequenza: candidate.frequenzaJoin,
    })
  }

  if (items.length > 0) return items
  return [
    {
      label: base,
      detail: candidate.viaTable ? `raggiungibile via ${candidate.viaTable} (join transitivo)` : 'nessuna relazione FK nota',
      insertText: base,
      filterText: t.name,
      frequenza: candidate.frequenzaJoin,
    },
  ]
}

// ---------- Self-join (il corso T-SQL dedica lezioni a "Cross Joins and Self Joins") ----------

export interface SelfJoinSuggestion {
  label: string
  detail: string
  insertText: string
  filterText: string
}

/**
 * Suggerimenti di SELF-JOIN: le tabelle già presenti nello statement (FROM/JOIN)
 * vengono riproposte come "tabella AS alias" per unire la tabella con sé stessa.
 * L'ON viene compilato dalle FK autoreferenziali (es. manager_id → id) usando il
 * riferimento esistente (alias o nome) sul lato contesto e un nuovo alias sull'altro.
 */
export function buildSelfJoinSuggestions(stmtText: string, summary: DatabaseSummary): SelfJoinSuggestion[] {
  const refs = extractStatementTableRefs(stmtText).filter(r => r.kind !== 'into')
  const tablesByLower = new Map<string, TableInfo>()
  for (const t of summary.tables) tablesByLower.set(t.name.toLowerCase(), t)
  const existingAliases = new Set(refs.filter(r => r.alias).map(r => r.alias!.toLowerCase()))
  const out: SelfJoinSuggestion[] = []
  const seen = new Set<string>()
  for (const r of refs) {
    const key = r.tableName.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const table = tablesByLower.get(key)
    if (!table) continue
    const ctxQual = r.alias ?? table.name
    // alias nuovo che non collide con quelli già scritti nello statement
    let newAlias = tableAlias(table.name)
    while (
      existingAliases.has(newAlias.toLowerCase()) ||
      newAlias.toLowerCase() === ctxQual.toLowerCase()
    ) {
      newAlias += '2'
    }
    const selfFks = summary.foreignKeys.filter(
      fk => fk.table.toLowerCase() === key && fk.refTable.toLowerCase() === key,
    )
    const base = qualified(table.schema, table.name)
    const aliasText = `${base} AS ${newAlias}`
    if (selfFks.length === 0) {
      out.push({
        label: aliasText,
        detail: 'self-join (scrivi l\'ON)',
        insertText: aliasText,
        filterText: table.name,
      })
      continue
    }
    // un elemento per ogni FK autoreferenziale (come "una voce per FK" dei JOIN)
    for (const fk of selfFks) {
      // il lato figlio (colonna FK) è il nuovo alias, il lato padre (refColumn) è il riferimento esistente
      const on = `${newAlias}.${sqlIdent(fk.column)} = ${sqlIdent(ctxQual)}.${sqlIdent(fk.refColumn)}`
      out.push({
        label: aliasText,
        detail: `self-join su ${on}`,
        insertText: `${aliasText} ON (${on})`,
        filterText: table.name,
      })
    }
  }
  return out
}

/**
 * Durata di esecuzione leggibile: sotto il secondo si mostra in MILLISECONDI ("12 ms"), altrimenti in
 * secondi con due decimali ("1,23 s"). Prima si vedevano solo "0,00 s" per le query veloci.
 */
export function formatDurata(ms: number | null | undefined): string {
  const v = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (v < 1000) return `${Math.round(v)} ms`
  return `${(v / 1000).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} s`
}
