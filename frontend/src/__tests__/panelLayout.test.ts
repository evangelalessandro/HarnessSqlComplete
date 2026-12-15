// "La lista oggetti si è nascosta e non torna": il pannello Database con un'altezza salvata più grande
// della sidebar schiacciava il pannello Oggetti (flex-1, min-h-0) a 0 px.
import { describe, expect, it } from 'vitest'
import { limitaAltezzaDb, DEFAULT_PANEL_STATE, normalizePanelState } from '../panelLayout'

describe('limitaAltezzaDb: lascia sempre spazio agli Oggetti', () => {
  it('un dockHeight enorme viene limitato a sidebar − 150', () => {
    expect(limitaAltezzaDb(5000, 800)).toBe(650)
  })

  it('un dockHeight normale resta com è', () => {
    expect(limitaAltezzaDb(180, 800)).toBe(180)
  })

  it('mai sotto 60 px (il Database resta visibile)', () => {
    expect(limitaAltezzaDb(20, 800)).toBe(60)
    expect(limitaAltezzaDb(10, 120)).toBe(60)
  })

  it('sidebar non misurata (0): si usa il valore salvato', () => {
    expect(limitaAltezzaDb(400, 0)).toBe(400)
  })

  it('valori non finiti non rompono', () => {
    expect(limitaAltezzaDb(Number.NaN, 800)).toBe(60)
    expect(limitaAltezzaDb(200, Number.NaN)).toBe(200)
  })
})

describe('stato pannelli: normalizzazione robusto', () => {
  it('un dockHeight esagerato da localStorage è preservato ma il rendering lo limita', () => {
    const s = normalizePanelState({ db: { dockHeight: 99999 }, objects: { open: true } })
    expect(s.db.dockHeight).toBe(99999)
    expect(limitaAltezzaDb(s.db.dockHeight, 700)).toBe(550)
  })

  it('stato mancante → default (entrambi aperti, ancorati a sinistra)', () => {
    const s = normalizePanelState(undefined)
    expect(s.db.open).toBe(true)
    expect(s.objects.open).toBe(true)
    expect(s.db.dockSide).toBe('left')
    expect(s.objects.dockSide).toBe('left')
    expect(DEFAULT_PANEL_STATE.objects.open).toBe(true)
  })
})
