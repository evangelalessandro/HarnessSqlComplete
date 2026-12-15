// Calcolo puro della larghezza del popup dell'intellisense in base al contenuto.
/** Larghezza minima del popup (px). */
export const MIN_LARGHEZZA = 260
/** Spazio per icona + frecce + bordi. */
const PADDING = 70

/**
 * Calcola la larghezza desiderata (px) dal contenuto visibile del popup.
 * `righe` = testo delle etichette e dei dettagli; `larghezzaCarattere` = larghezza media di un carattere
 * nel font dell'editor; `larghezzaEditor` = larghezza dell'editor.
 */
export function larghezzaPopupIntellisense(
  righe: { etichetta: string; dettaglio?: string }[],
  larghezzaCarattere: number,
  larghezzaEditor: number,
): number {
  const caratteri = righe.reduce(
    (max, r) => Math.max(max, (r.etichetta ?? '').length, r.dettaglio ? r.dettaglio.length * 0.8 : 0),
    0,
  )
  const voluta = Math.round(caratteri * larghezzaCarattere + PADDING)
  const massima = Math.max(MIN_LARGHEZZA, Math.floor(larghezzaEditor * 0.9))
  return Math.min(massima, Math.max(MIN_LARGHEZZA, voluta))
}


