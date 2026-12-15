// Durata di esecuzione leggibile: sotto il secondo in millisecondi, altrimenti in secondi con due decimali.
// (Prima si vedeva sempre "0,00 s" per le query veloci.)
import { describe, expect, it } from 'vitest'
import { formatDurata } from '../helpers'

describe('formatDurata', () => {
  it('sotto il secondo: millisecondi', () => {
    expect(formatDurata(0)).toBe('0 ms')
    expect(formatDurata(12)).toBe('12 ms')
    expect(formatDurata(999.4)).toBe('999 ms')
  })

  it('da un secondo in su: secondi con due decimali (virgola italiana)', () => {
    expect(formatDurata(1000)).toBe('1,00 s')
    expect(formatDurata(1234)).toBe('1,23 s')
    expect(formatDurata(65000)).toBe('65,00 s')
  })

  it('valori mancanti o non validi: 0 ms (non "NaN")', () => {
    expect(formatDurata(undefined)).toBe('0 ms')
    expect(formatDurata(null)).toBe('0 ms')
    expect(formatDurata(Number.NaN)).toBe('0 ms')
    expect(formatDurata(-5)).toBe('0 ms')
  })
})
