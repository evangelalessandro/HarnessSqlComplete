// Larghezza del popup dell'intellisense in base al CONTENUTO: Monaco calcola la larghezza con l'85°
// percentile delle etichette (e solo le etichette, non i dettagli) e con fisso 430px base, quindi con nomi
// lunghi (dbo.ws_CUSTOM_… ) o dettagli lunghi il popup taglia il testo e compare lo scroll orizzontale.
//
// Qui, dopo ogni aggiornamento del popup, si misura la riga più larga visibile (etichetta + dettaglio) e si
// allarga il popup fino a mostrarla tutta (max 90% dell'editor), senza mai stringerlo sotto il minimo.
import * as monaco from 'monaco-editor'
import { larghezzaPopupIntellisense, MIN_LARGHEZZA } from './suggestWidthCalc'

/** Rende il popup dell'intellisense largo quanto il contenuto (larghezza dinamica). */
export function registerSuggestAutoWidth(editor: monaco.editor.IStandaloneCodeEditor): monaco.IDisposable[] {
  const domEditor = editor.getDomNode()
  if (!domEditor) return []
  let timer: number | null = null

  const regola = () => {
    timer = null
    const widget = domEditor.querySelector<HTMLElement>('.suggest-widget')
    if (!widget || !widget.classList.contains('visible')) return
    const info = editor.getOption(monaco.editor.EditorOption.fontInfo)
    const larghezzaCarattere = info.typicalHalfwidthCharacterWidth || 7
    const righe = [...widget.querySelectorAll<HTMLElement>('.monaco-list-row')].map(r => {
      const etichetta = r.querySelector<HTMLElement>('.label-name')?.textContent ?? ''
      const dettaglio = r.querySelector<HTMLElement>('.label-description, .details-label')?.textContent ?? ''
      return { etichetta, dettaglio }
    })
    if (righe.length === 0) return
    const larghezzaEditor = domEditor.getBoundingClientRect().width || 800
    const larghezza = larghezzaPopupIntellisense(righe, larghezzaCarattere, larghezzaEditor)
    // niente loop: si imposta solo se diversa di più di 2px
    const attuale = widget.getBoundingClientRect().width
    if (Math.abs(attuale - larghezza) <= 2) return
    widget.style.width = `${larghezza}px`
    widget.style.minWidth = `${Math.min(MIN_LARGHEZZA, larghezza)}px`
    // anche la lista interna deve seguire la nuova larghezza
    const lista = widget.querySelector<HTMLElement>('.monaco-list')
    if (lista) lista.style.width = `${larghezza}px`
  }

  const programma = () => {
    if (timer !== null) return
    timer = window.setTimeout(regola, 60)
  }

  const osservatore = new MutationObserver(programma)
  osservatore.observe(domEditor, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] })
  const d1 = editor.onDidChangeModelContent(programma)
  const d2 = editor.onDidChangeCursorPosition(programma)
  // prima regolazione all'avvio
  programma()
  return [
    { dispose: () => { if (timer !== null) window.clearTimeout(timer) } },
    { dispose: () => osservatore.disconnect() },
    d1,
    d2,
  ]
}
