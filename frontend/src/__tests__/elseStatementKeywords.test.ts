// Dopo ELSE/THEN di un IF si sta per scrivere uno statement: servono SOLO le keyword di statement
// (niente tabelle/procedure sciolte). Un ELSE/THEN di un CASE invece è un'espressione → colonne.
//
// Segnalazione utente: "e l'intellisense riesci a migliorarlo? quando faccio un else di seguito mi propone
// della roba senza senso".
import { describe, expect, it } from 'vitest'
import { classifyContext as ctx } from '../intellisenseContext'

const c = (prefix: string, stmtBefore = prefix) => ctx({ prefix, stmtBefore })

describe('ELSE/THEN di un IF: solo keyword di statement', () => {
  it('dopo ELSE a inizio riga: statementStart, niente tabelle né procedure', () => {
    const r = c('IF @x = 1\nBEGIN\n  PRINT 1\nEND\nELSE\n  ')
    expect(r.kind).toBe('statementStart')
    expect(r.statementStart).toBe(true)
    expect(r.allowed).toContain('keywords')
    expect(r.allowed).not.toContain('tables')
    expect(r.allowed).not.toContain('views')
    expect(r.allowed).not.toContain('procedures')
  })

  it('dopo ELSE sulla stessa riga (con spazio): stesso trattamento', () => {
    const r = c('IF @x = 1 SET @y = 2 ELSE ')
    expect(r.statementStart).toBe(true)
    expect(r.allowed).toContain('keywords')
    expect(r.allowed).not.toContain('tables')
  })

  it('dopo THEN di un IF: solo keyword', () => {
    const r = c('IF @x = 1 THEN ')
    expect(r.statementStart).toBe(true)
    expect(r.allowed).not.toContain('tables')
    expect(r.allowed).not.toContain('procedures')
  })

  it('dopo BEGIN di un blocco: solo keyword', () => {
    const r = c('IF @x = 1\nBEGIN\n  ')
    expect(r.statementStart).toBe(true)
    expect(r.allowed).toEqual(['keywords', 'snippets'])
  })

  it('all inizio vuoto del documento restano anche tabelle e procedure', () => {
    const r = c('')
    expect(r.statementStart).toBe(true)
    expect(r.allowed).toContain('tables')
    expect(r.allowed).toContain('procedures')
  })
})

describe('ELSE/THEN di un CASE: è un espressione, non uno statement', () => {
  it('CASE … ELSE dentro una SELECT: colonne/funzioni, non statementStart', () => {
    const sql = 'SELECT CASE WHEN a = 1 THEN 1 ELSE '
    const r = c(sql)
    expect(r.statementStart).toBe(false)
    expect(r.isColumnContext).toBe(true)
    expect(r.inSelectList).toBe(true)
  })

  it('CASE … THEN within a WHERE: contesto colonne', () => {
    const r = c('SELECT * FROM T WHERE CASE WHEN a = 1 THEN ')
    expect(r.isColumnContext).toBe(true)
  })

  it('CASE … ELSE in una WHERE: contesto colonne', () => {
    const r = c('SELECT * FROM T WHERE CASE WHEN a = 1 THEN 1 ELSE ')
    expect(r.isColumnContext).toBe(true)
    expect(r.statementStart).toBe(false)
  })

  it('dopo la chiusura del CASE, un ELSE di IF torna keyword', () => {
    const r = c('IF EXISTS (SELECT CASE WHEN a = 1 THEN 1 ELSE 2 END FROM T)\nELSE\n  ')
    expect(r.statementStart).toBe(true)
    expect(r.allowed).toContain('keywords')
    expect(r.allowed).not.toContain('tables')
  })
})
