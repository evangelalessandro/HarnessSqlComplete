// Larghezza del popup dell'intellisense in base al contenuto: l'etichetta più lunga (e il dettaglio)
// devono stare senza tagli, mai oltre il 90% dell'editor.
import { describe, expect, it } from 'vitest'
import { larghezzaPopupIntellisense } from '../suggestWidthCalc'

describe('larghezzaPopupIntellisense', () => {
  it('etichette corte: resta al minimo (260)', () => {
    expect(larghezzaPopupIntellisense([{ etichetta: 'SELECT' }], 7, 900)).toBe(260)
  })

  it('cresce con l etichetta più lunga', () => {
    const w = larghezzaPopupIntellisense([{ etichetta: 'dbo.ws_CUSTOM_Handheld_Kitting_Bay_To_Rack_St1_GetList' }], 7, 1200)
    expect(w).toBeGreaterThan(260)
    expect(w).toBeGreaterThan(300)
  })

  it('tiene conto del dettaglio (in cui stanno tipo e info)', () => {
    const soloEtichetta = larghezzaPopupIntellisense([{ etichetta: 'X' }], 7, 1200)
    const conDettaglio = larghezzaPopupIntellisense(
      [{ etichetta: 'X', dettaglio: 'un dettaglio molto lungo che occupa spazio a destra' }],
      7,
      1200,
    )
    expect(conDettaglio).toBeGreaterThan(soloEtichetta)
  })

  it('non supera il 90% della larghezza dell editor', () => {
    const lunga = 'X'.repeat(500)
    expect(larghezzaPopupIntellisense([{ etichetta: lunga }], 7, 1000)).toBe(900)
  })

  it('editor piccolissimo: resta almeno al minimo', () => {
    expect(larghezzaPopupIntellisense([{ etichetta: 'SELECT' }], 7, 100)).toBe(260)
  })

  it('nessuna riga: minimo', () => {
    expect(larghezzaPopupIntellisense([], 7, 900)).toBe(260)
  })
})
