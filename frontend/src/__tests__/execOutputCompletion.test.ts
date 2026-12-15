// @vitest-environment jsdom
// Segnalazione utente: "EXEC ws_…_UDS @USER=USER, @ORDER=ORDER, @SU OUTPUT" — il parametro OUTPUT arrivava
// senza la variabile dichiarata. Dopo aver digitato il NOME COMPLETO della procedura il popup deve
// proporre la procedura (con DECLARE via additionalTextEdits e @SU = @SU OUTPUT), non la lista parametri.
import { describe, expect, it } from 'vitest'
import * as monaco from 'monaco-editor'
import { provideSqlCompletions } from '../sqlCompletions'
import type { DatabaseSummary } from '../types'

const procur = {
  schema: 'dbo',
  name: 'ws_TEST_Kitting_UDS',
  createDate: null,
  parameters: [
    { name: 'USER', dataType: 'nvarchar(50)', mode: 'IN' },
    { name: 'ORDER', dataType: 'nvarchar(50)', mode: 'IN' },
    { name: 'SU', dataType: 'decimal(15, 0)', mode: 'OUTPUT' },
  ],
}
const summary = {
  tables: [],
  views: [],
  procedures: [procur, { schema: 'dbo', name: 'sp_CheckSqlServerVersion', createDate: null, parameters: [] }],
  functions: [],
  triggers: [],
  foreignKeys: [],
  checkConstraints: [],
  databases: [],
  cooccurrences: [],
} as unknown as DatabaseSummary

function suggest(sql: string) {
  const model = monaco.editor.createModel(sql, 'sql')
  try {
    return provideSqlCompletions({
      model,
      position: model.getPositionAt(sql.length),
      state: { connectionId: 'test', summary, aiEnabled: false, onExecute: () => {} },
    }).suggestions
  } finally {
    model.dispose()
  }
}

const etichetta = (s: { label: unknown }) => {
  const l = s.label as string | { label: string }
  return typeof l === 'string' ? l : l.label
}

describe('EXEC con nome completo della procedura', () => {
  it('propone la PROCEDURA (non la lista parametri) con DECLARE e @SU = @SU OUTPUT', () => {
    const voci = suggest('EXEC ws_TEST_Kitting_UDS')
    const proc = voci.find(v => etichetta(v) === 'dbo.ws_TEST_Kitting_UDS')
    expect(proc).toBeDefined()
    const insert = String(proc!.insertText)
    expect(insert).toContain('@USER=')
    expect(insert).toMatch(/@SU\s*=\s*@SU\s+OUTPUT/)
    // la dichiarazione della variabile OUTPUT arriva come additionalTextEdit prima della riga EXEC
    const edits = proc!.additionalTextEdits ?? []
    expect(edits.length).toBe(1)
    expect(edits[0].text).toBe('DECLARE @SU decimal(15, 0);\n')
    expect(edits[0].range.startLineNumber).toBe(1)
    expect(edits[0].range.startColumn).toBe(1)
    // non deve uscire la voce "@SU" (parametro) al posto della procedura
    expect(voci.some(v => etichetta(v) === '@SU')).toBe(false)
  })

  it('stesso comportamento con lo schema digitato (EXEC dbo.nome)', () => {
    const voci = suggest('EXEC dbo.ws_TEST_Kitting_UDS')
    const proc = voci.find(v => etichetta(v) === 'dbo.ws_TEST_Kitting_UDS')
    expect(proc).toBeDefined()
    expect(String(proc!.insertText)).toMatch(/@SU\s*=\s*@SU\s+OUTPUT/)
    expect(proc!.additionalTextEdits?.[0]?.text).toBe('DECLARE @SU decimal(15, 0);\n')
  })

  it('a inizio statement propone DECLARE + EXEC nello snippet', () => {
    const voci = suggest('ws_TEST_Kitting_UDS')
    const proc = voci.find(v => etichetta(v) === 'dbo.ws_TEST_Kitting_UDS')
    expect(proc).toBeDefined()
    expect(String(proc!.insertText)).toContain('DECLARE @SU decimal(15, 0);\nEXEC ws_TEST_Kitting_UDS')
    expect(String(proc!.insertText)).toMatch(/@SU\s*=\s*@SU\s+OUTPUT/)
  })

  it('dentro un BEGIN indentato: lo snippet ha le righe senza rientro manuale (lo aggiunge Monaco)', () => {
    // Monaco indenta le righe successive di uno snippet con adjustIndentation: aggiungendo qui il
    // rientro verrebbe raddoppiato (verificato nel browser: 8 spazi invece di 4). Quindi l'insertText
    // ha "DECLARE …\nEXEC …" e il rientro lo gestisce il snippet; l'edit del DECLARE (additionalTextEdit,
    // non snippet) tiene invece il rientro esplicito (test successivo).
    const voci = suggest('IF @x = 1\nBEGIN\n    SELECT 1;\n    ws_TEST_Kitting_UDS')
    const proc = voci.find(v => etichetta(v) === 'dbo.ws_TEST_Kitting_UDS')
    expect(proc).toBeDefined()
    const insert = String(proc!.insertText)
    expect(insert.startsWith('DECLARE @SU decimal(15, 0);\nEXEC ws_TEST_Kitting_UDS')).toBe(true)
    expect(proc!.insertTextRules).toBe(4) // InsertAsSnippet: Monaco applica l'indentazione
  })

  it('dopo EXEC dbo. dentro un BEGIN: il DECLARE aggiunto ha il rientro della riga', () => {
    const voci = suggest('IF @x = 1\nBEGIN\n    EXEC dbo.ws_TEST_Kitting_UDS')
    const proc = voci.find(v => etichetta(v) === 'dbo.ws_TEST_Kitting_UDS')
    expect(proc).toBeDefined()
    expect(proc!.additionalTextEdits?.[0]?.text).toBe('    DECLARE @SU decimal(15, 0);\n')
  })
  it('dopo "EXEC proc " (spazio, parola vuota) propone i parametri: @SU = @SU OUTPUT con DECLARE', () => {
    const voci = suggest('EXEC ws_TEST_Kitting_UDS ')
    const su = voci.find(v => etichetta(v) === '@SU')
    expect(su).toBeDefined()
    expect(String(su!.insertText)).toBe('@SU = @SU OUTPUT')
    expect(su!.additionalTextEdits?.[0]?.text).toBe('DECLARE @SU decimal(15, 0);\n')
    const tutti = voci.find(v => etichetta(v) === '— tutti i parametri —')
    expect(tutti).toBeDefined()
    expect(String(tutti!.insertText)).toMatch(/@SU = @SU OUTPUT/)
    expect(tutti!.additionalTextEdits?.[0]?.text).toBe('DECLARE @SU decimal(15, 0);\n')
  })
})
