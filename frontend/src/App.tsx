import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, AppWindow, BookOpen, Clock, CornerDownRight, Database as DbIcon, FilePlus2, PanelLeft, PanelLeftOpen, Pin, Plus, RotateCcw, RefreshCw, Search, StickyNote, Table2, TerminalSquare, Unplug, X } from 'lucide-react'
import type { ReactNode } from 'react'
import monaco from './monacoSetup'
import { api } from './api'
import { dbTabColor, detectPrintMagic, formatDurata, nextDragonLevel, normalizeTabIcon, scriptCreateTable, TAB_ICON_PRESETS, toCreateOrAlterStatement } from './helpers'
import { openSqlFiles, saveSqlFile } from './fileSave'
import { loadDbColors, saveDbColors } from './dbColors'
import { loadSettings, saveSettings } from './settings'
import type { EditorSettings } from './settings'
import { loadPersistedTabs, persistTabs } from './tabStorage'
import { ordineMru, prossimaSelezione } from './tabSwitcher'
import { buildTabClosePlan, countClosableTabs, graphTabIndex, insertTabAt, reportTabIndex, risultatiVisibiliPer, searchTabIndex } from './tabOps'
import type { MotoreFormattazione, OpzioniSqlFluff } from './formatEngine'
import {
  MAX_TAB_DEPTH,
  childParentFor,
  closeTabIds,
  descendants,
  insertTabAsChild,
  moveTabSubtree,
  sanitizeTabParents,
  tabDepth,

} from './tabTree'
import type { NewTabPosition, TabCloseMode } from './tabOps'
import type { AutocompleteStatus, ConnectResponse, DatabaseSummary, EditorTab, QueryMessage, QueryResult, RoutineCallGraph } from './types'
import { chooseResultTab } from './queryTabs'
import { pickSqlToExecute } from './executeSelection'
import { costruisciAnteprima } from './dmlPreview'
import { analizzaPiano } from './executionPlan'
import type { PianoEsecuzione } from './executionPlan'
import ExecutionPlanPanel from './components/ExecutionPlanPanel'
import { statementAttorno } from './inlineSuggest'
import {
  etichettaOggetto,
  improntaDefinizione,
  nuovoObjectRef,
  quandoAperta,
  stessaDefinizione,
  testoPerLaTab,
  trovaTabOggetto,
  versioneSuperata,
} from './objectVersion'
import { isRefreshSchemaShortcut, isToggleResultsShortcut } from './shortcuts'
import {
  clearQueryStats,
  emptyQueryStats,
  loadQueryStats,
  recordEdit,
  recordExecution,
  saveQueryStats,
  type QueryStats,
} from './gamification'
import { QueryStatsBadge, QueryStatsModal } from './components/QueryStatsPanel'
import { hasErrorMessage, messageRevealLine, errorObjectsFor, routineStartLine } from './sqlMessages'
import type { ErrorObjectRef } from './sqlMessages'
import CallGraphPanel from './components/CallGraphPanel'
import SearchPanel from './components/SearchPanel'
import XmlViewerTab from './components/XmlViewerTab'
import TableReportPanel from './components/TableReportPanel'
import LoginScreen from './components/LoginScreen'
import Sidebar from './components/Sidebar'
import SqlEditor, { DEFAULT_SQL } from './components/SqlEditor'
import ResultsPanel from './components/ResultsPanel'
import PrintPanel from './components/PrintPanel'
import HelpPage from './components/HelpPage'
import { FileDropZone } from './components/FileDropZone'
import DragonBackground from './components/DragonBackground'
import { Badge, Button } from './components/ui'

type Tab = 'results' | 'print'

const firstTab = (): EditorTab => ({ id: 'tab-1', title: 'Query 1', sql: DEFAULT_SQL })

/** Come è mostrata la scheda con database e oggetti. */
type SidebarMode = 'agganciata' | 'flottante' | 'nascosta'
/**
 * MANIGLIA TONDA di un divisore (richiesta utente: "un pulsante tondo per le splitter per poterle
 * muovere più agilmente"): un cerchio con tre puntini al centro del divisore. Si vede sempre, anche
 * senza passarci sopra col mouse, e si afferra molto meglio della linea sottile.
 */
function ManigliaDivisore({ orientamento }: { orientamento: 'verticale' | 'orizzontale' }) {
  const verticale = orientamento === 'verticale'
  return (
    <span
      className={`pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center gap-[3px] rounded-full border border-zinc-600 bg-zinc-800/95 shadow-md transition-colors group-hover:border-sky-400 group-hover:bg-sky-900/80 ${
        verticale ? 'flex-col px-1 py-1.5' : 'flex-row px-1.5 py-1'
      }`}
      aria-hidden="true"
    >
      {[0, 1, 2].map(i => (
        <span key={i} className="h-[3px] w-[3px] rounded-full bg-zinc-400 group-hover:bg-sky-300" />
      ))}
    </span>
  )
}

export default function App() {
  const [connection, setConnection] = useState<ConnectResponse | null>(null)
  const [summary, setSummary] = useState<DatabaseSummary | null>(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  // DIAGRAMMA CHIAMATE: legami fra routine (chi chiama chi) di tutto il database,
  // caricati alla prima apertura del diagramma e riusati; lo stato "quale routine" sta nella tab.
  const [callGraph, setCallGraph] = useState<RoutineCallGraph | null>(null)
  const [callGraphLoading, setCallGraphLoading] = useState(false)
  const [callGraphError, setCallGraphError] = useState<string | null>(null)
  // Risultati LEGATI alla singola tab dell'editor (non condivisi tra le tab)
  const [tabResults, setTabResults] = useState<Record<string, QueryResult | null>>({})
  const [tabExecuting, setTabExecuting] = useState<Record<string, boolean>>({})
  const [tabResultTab, setTabResultTab] = useState<Record<string, Tab>>({})
  // Vista dei risultati "tutti i result set in sequenza": IMPOSTAZIONE DELLA TAB (la ricorda
  // ogni editor, così tornando sulla tab si ritrova la stessa vista)
  const [tabSetsInSequenza, setTabSetsInSequenza] = useState<Record<string, boolean>>({})
  // SQL eseguito per tab: propone la tabella target del generatore della griglia risultati
  const [tabSql, setTabSql] = useState<Record<string, string>>({})
  // GAMIFICATION: statistiche di lavoro per tab (tempo, esecuzioni ok/errore, XP)
  const [tabStats, setTabStats] = useState<Record<string, QueryStats>>({})
  const [statsOpen, setStatsOpen] = useState(false)
  // descrizione libera della tab (nota utente): tab in modifica + bozza
  const [descEditingTab, setDescEditingTab] = useState<string | null>(null)
  const [descDraft, setDescDraft] = useState('')
  const [titleDraft, setTitleDraft] = useState('')
  // icona/emoji della tab in modifica (nel popover titolo & descrizione)
  const [iconDraft, setIconDraft] = useState('')
  // Menu contestuale della tab (tasto destro): chiusure multiple in stile SSMS
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  /**
   * Chiusura di una tab che ha figlie aperte: si chiede se chiudere anche loro
   * (richiesta utente). `childIds` sono tutte le discendenti ancora aperte.
   */
  const [closeConfirm, setCloseConfirm] = useState<{ id: string; childIds: string[] } | null>(null)
  /**
   * Riga su cui portare il cursore quando si apre un oggetto da un errore
   * (es. "Procedura ws_X, Riga 42"): la consuma l'effetto che carica il testo della tab.
   */
  const pendingRevealRef = useRef<{ tabId: string; line: number } | null>(null)
  /**
   * Posizione del cursore (e scorrimento) di ogni tab: riaprendo una tab si torna dove si era,
   * invece di saltare all'inizio del testo.
   */
  const tabCursorsRef = useRef<
    Record<string, { selection: monaco.Selection | null; scrollTop: number; scrollLeft: number }>
  >({})
  // Overflow delle tab: a capo su 2 righe; oltre compare il pulsante "»" con l'elenco
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const [tabOverflow, setTabOverflow] = useState(false)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [aiEnabled, setAiEnabled] = useState(true)
  const [aiStatus, setAiStatus] = useState<AutocompleteStatus | null>(null)
  const [banner, setBanner] = useState<string | null>(null)
  /**
   * NOTA (non è un errore): messaggio breve e non invadente, es. "«dbo.X» era già aperta: sei
   * sulla tab esistente". Si chiude da sola dopo qualche secondo o con un clic.
   */
  const [nota, setNota] = useState<{ testo: string; tono: 'info' | 'attenzione'; chiave?: 'transazione' | 'database-cambiato' } | null>(null)
  const [editor, setEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null)
  /** PIANO DI ESECUZIONE: pannello, piano analizzato, errore, caricamento. */
  const [piano, setPiano] = useState<PianoEsecuzione | null>(null)
  const [pianoErrore, setPianoErrore] = useState<string | null>(null)
  const [pianoInCorso, setPianoInCorso] = useState(false)
  const [pianoAperto, setPianoAperto] = useState(false)
  const [pianoAltri, setPianoAltri] = useState(0)

  // Drago e fuoco: compaiono SOLO se la query eseguita contiene PRINT 'drago' / PRINT 'fuoco'.
  // Il drago si "nutre" (livello 0-100 persistito) a ogni invocazione e resta visibile ~8s.
  const [dragonLevel, setDragonLevel] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('sql-intelli:dragon') ?? 0)
      return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0
    } catch {
      return 0
    }
  })
  const [dragonShow, setDragonShow] = useState(false)
  const dragonTimer = useRef<number | null>(null)
  // Colpo di fuoco: incrementato SOLO quando la query contiene PRINT 'fuoco'
  const [fireTick, setFireTick] = useState(0)

  /** Evoca il drago per ~8 secondi. */
  const summonDragon = () => {
    setDragonShow(true)
    if (dragonTimer.current !== null) window.clearTimeout(dragonTimer.current)
    dragonTimer.current = window.setTimeout(() => setDragonShow(false), 8000)
  }

  // Pagina di aiuto (apribile dal sito)
  const [helpOpen, setHelpOpen] = useState(false)

  // Colori personalizzati per database (persistiti in localStorage)
  const [dbColors, setDbColors] = useState<Record<string, string>>(() => loadDbColors())

  // Impostazioni editor (font e tema)
  const [settings, setSettings] = useState<EditorSettings>(() => loadSettings())

  // --- Split editor/risultati: percentuale dell'editor (divider trascinabile) e visibilità risultati (Ctrl+R) ---
  const [editorPct, setEditorPct] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('sql-intelli:split-pct') ?? 52)
      return Number.isFinite(v) ? Math.min(85, Math.max(15, v)) : 52
    } catch {
      return 52
    }
  })
  /**
   * PANNELLO RISULTATI: la visibilità è PER TAB (prima era globale: nascondendolo in una tab
   * spariva in tutte). Ctrl+R agisce sulla tab attiva. La preferenza dell'ultima scelta si
   * ricorda solo come valore iniziale delle tab NUOVE.
   */
  const [risultatiPredefiniti, setRisultatiPredefiniti] = useState<boolean>(() => {
    try {
      return (localStorage.getItem('sql-intelli:split-results') ?? '1') !== '0'
    } catch {
      return true
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem('sql-intelli:split-pct', String(editorPct))
    } catch {
      /* ignora */
    }
  }, [editorPct])
  useEffect(() => {
    try {
      localStorage.setItem('sql-intelli:split-results', risultatiPredefiniti ? '1' : '0')
    } catch {
      /* ignora */
    }
  }, [risultatiPredefiniti])

  const editorPaneRef = useRef<HTMLDivElement | null>(null)
  const resultsPaneRef = useRef<HTMLDivElement | null>(null)
  const splitDrag = useRef<{ startY: number; startPct: number; totalH: number } | null>(null)

  const startSplitDrag = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    const totalH =
      (editorPaneRef.current?.offsetHeight ?? 0) + (resultsPaneRef.current?.offsetHeight ?? 0)
    if (totalH <= 0) return
    splitDrag.current = { startY: e.clientY, startPct: editorPct, totalH }
    const onMove = (ev: MouseEvent) => {
      const d = splitDrag.current
      if (!d) return
      const next = Math.min(85, Math.max(15, d.startPct + ((ev.clientY - d.startY) / d.totalH) * 100))
      setEditorPct(next)
    }
    const onUp = () => {
      splitDrag.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // (Ctrl+R: vedi più sotto, dopo la definizione di "risultatiVisibili" — dipende dalla tab attiva)

  /**
   * Layout dei pannelli (persistito): larghezza della sidebar, pannello agganciato a destra e
   * MODALITÀ DELLA SIDEBAR.
   *
   * RICHIESTA UTENTE: "dammi il modo di chiudere del tutto o mettere flottante la scheda con oggetti e
   * database". Tre modi:
   *  - 'agganciata' (default): colonna a sinistra come sempre;
   *  - 'flottante': pannello sovrapposto all'editor (si guadagna tutta la larghezza), con ombra e
   *    angoli arrotondati; si sposta/ridimensiona come prima e si richiude con la X;
   *  - 'nascosta': via del tutto; resta una linguetta sul bordo per riaprirla (o Ctrl+B).
   */
  const [layout, setLayout] = useState<{
    sidebarWidth: number
    rightDock: { panel: 'db' | 'objects'; width: number } | null
    sidebarMode: SidebarMode
  }>(() => {
    try {
      const raw = localStorage.getItem('sql-intelli:layout')
      if (raw) {
        const p = JSON.parse(raw)
        const modo: SidebarMode =
          p.sidebarMode === 'flottante' || p.sidebarMode === 'nascosta' ? p.sidebarMode : 'agganciata'
        return {
          sidebarWidth: typeof p.sidebarWidth === 'number' ? Math.min(560, Math.max(220, p.sidebarWidth)) : 320,
          rightDock: p.rightDock ?? null,
          sidebarMode: modo,
        }
      }
    } catch {
      /* ignora */
    }
    return { sidebarWidth: 320, rightDock: null, sidebarMode: 'agganciata' as SidebarMode }
  })
  const setLayoutAndPersist = useCallback(
    (updater: (prev: typeof layout) => typeof layout) => {
      setLayout(prev => {
        const next = updater(prev)
        try {
          localStorage.setItem('sql-intelli:layout', JSON.stringify(next))
        } catch {
          /* ignora */
        }
        return next
      })
    },
    [],
  )
  /** Cambia la modalità della sidebar (agganciata / flottante / nascosta) e la salva. */
  const setSidebarMode = useCallback(
    (modo: SidebarMode) => {
      setLayoutAndPersist(prev => ({ ...prev, sidebarMode: modo }))
    },
    [setLayoutAndPersist],
  )

  // Ctrl+B: mostra/nasconde la sidebar (come in VS Code). Se è flottante, la si nasconde.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      if (e.key.toLowerCase() !== 'b') return
      const t = e.target as HTMLElement | null
      // dentro l'editor Monaco Ctrl+B non deve essere rubato (Monaco non lo usa, ma per sicurezza)
      if (t && t.closest('.monaco-editor')) return
      e.preventDefault()
      setLayoutAndPersist(prev => ({
        ...prev,
        sidebarMode: prev.sidebarMode === 'nascosta' ? 'agganciata' : 'nascosta',
      }))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setLayoutAndPersist])

  /** Elemento della colonna destra: destinazione del portal dei pannelli agganciati a destra. */
  const [rightDockEl, setRightDockEl] = useState<HTMLElement | null>(null)
  const rightDockRefCb = useCallback((el: HTMLElement | null) => setRightDockEl(el), [])

  // Ridimensiona la larghezza della sidebar (trascina il bordo destro)
  const sidebarResizeRef = useRef(false)
  const onSidebarResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    sidebarResizeRef.current = true
    const startX = e.clientX
    const startW = layout.sidebarWidth
    const onMove = (ev: MouseEvent) => {
      if (!sidebarResizeRef.current) return
      const w = Math.min(560, Math.max(220, startW + (ev.clientX - startX)))
      setLayoutAndPersist(prev => ({ ...prev, sidebarWidth: Math.round(w) }))
    }
    const onUp = () => {
      sidebarResizeRef.current = false
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // Ridimensiona la larghezza della colonna destra (trascina il bordo sinistro)
  const rightResizeRef = useRef(false)
  const onRightResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    rightResizeRef.current = true
    const startX = e.clientX
    const startW = layout.rightDock?.width ?? 300
    const onMove = (ev: MouseEvent) => {
      if (!rightResizeRef.current) return
      const w = Math.min(560, Math.max(200, startW + (startX - ev.clientX)))
      setLayoutAndPersist(prev =>
        prev.rightDock ? { ...prev, rightDock: { ...prev.rightDock, width: Math.round(w) } } : prev,
      )
    }
    const onUp = () => {
      rightResizeRef.current = false
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  // La Sidebar notifica quale pannello è agganciato a destra → mostra/nasconde la colonna
  const handleRightDockChange = useCallback(
    (panel: 'db' | 'objects' | null) => {
      setLayoutAndPersist(prev => ({
        ...prev,
        rightDock: panel ? { panel, width: prev.rightDock?.width ?? 300 } : null,
      }))
    },
    [setLayoutAndPersist],
  )

  const zoomFont = useCallback((delta: number) => {
    setSettings(prev => {
      const next: EditorSettings = { ...prev, fontSize: Math.min(40, Math.max(8, prev.fontSize + delta)) }
      saveSettings(next)
      return next
    })
  }, [])

  /** Virgola a capo automatica (Invio dopo la virgola): impostazione di scrittura, persistita. */
  const setVirgolaACapo = useCallback((virgolaACapo: boolean) => {
    setSettings(prev => {
      const next: EditorSettings = { ...prev, virgolaACapo }
      saveSettings(next)
      return next
    })
  }, [])

  /** Motore di formattazione scelto (nostro profilo T-SQL oppure SQLFluff, che gira sul backend). */
  const setFormatter = useCallback((formatter: MotoreFormattazione) => {
    setSettings(prev => {
      const next: EditorSettings = { ...prev, formatter }
      saveSettings(next)
      return next
    })
  }, [])

  /** Opzioni di SQLFluff (rientri, maiuscole, virgola, larghezza riga). */
  const setSqlFluffOptions = useCallback((sqlFluff: OpzioniSqlFluff) => {
    setSettings(prev => {
      const next: EditorSettings = { ...prev, sqlFluff }
      saveSettings(next)
      return next
    })
  }, [])

  const toggleTheme = useCallback(() => {
    setSettings(prev => {
      const next: EditorSettings = { ...prev, theme: prev.theme === 'vs-dark' ? 'vs' : 'vs-dark' }
      saveSettings(next)
      return next
    })
  }, [])

  /**
   * Dove aprire le nuove tab diverse da quella creata col pulsante "+": il valore vive in un
   * ref perché `newEditorTab` è una callback stabile (usata anche da fuori).
   */
  const newTabPositionRef = useRef<NewTabPosition>(settings.newTabPosition)
  newTabPositionRef.current = settings.newTabPosition

  // Applica il tema all'intera pagina (html.theme-light) e all'editor Monaco
  useEffect(() => {
    document.documentElement.classList.toggle('theme-light', settings.theme === 'vs')
  }, [settings.theme])

  const handleSetDbColor = useCallback((db: string, color: string | null) => {
    setDbColors(prev => {
      const next = { ...prev }
      if (color) next[db] = color
      else delete next[db]
      saveDbColors(next)
      return next
    })
  }, [])

  // --- Tab dell'editor (multi-tab): salvate in localStorage PER ISTANZA SQL ---
  // All'avvio non c'è ancora una connessione: le tab dell'istanza vengono caricate
  // in handleConnected quando ci si collega.
  const [tabsInstance, setTabsInstance] = useState<string | null>(null)
  const [editorTabs, setEditorTabs] = useState<EditorTab[]>(() => [firstTab()])
  const [activeEditorTab, setActiveEditorTab] = useState('tab-1')
  /**
   * Switcher delle tab (stile Alt+Tab di Windows): elenco delle tab in ordine di ULTIMO USO (MRU).
   * Con Alt+PagSu/PagGiù tenuto premuto si scorre la lista; rilasciando Alt si apre la tab scelta.
   * (Alt+Tab è del sistema operativo: il browser non lo passa alla pagina.)
   */
  const [switcher, setSwitcher] = useState<{ ids: string[]; sel: number } | null>(null)
  const switcherRef = useRef<{ ids: string[]; sel: number } | null>(null)
  /** Tab in ordine di ultimo uso (la prima è quella attiva). */
  const mruRef = useRef<string[]>([activeEditorTab])
  const tabCounter = useRef(2)
  for (const t of editorTabs) {
    const n = Number(t.id.replace(/^tab-/, ''))
    if (!Number.isNaN(n) && n >= tabCounter.current) tabCounter.current = n + 1
  }
  /**
   * COPIE AGGIORNATE di stato e connessione per le funzioni asincrone (cambio database).
   * Servono perché `switchDatabase` gira DENTRO UNA CODA: quando parte, il `connection` catturato
   * dalla closure è quello di quando è stata chiamata, che nel frattempo può essere già cambiato.
   * Leggendole dai ref si ottiene sempre il valore VERO del momento (era la causa per cui una tab
   * restava con il database sbagliato).
   */
  const connectionRef = useRef<ConnectResponse | null>(null)
  const editorTabsRef = useRef<EditorTab[]>(editorTabs)
  const activeEditorTabRef = useRef<string>(activeEditorTab)
  /** Coda dei cambi database: uno per volta, nell'ordine richiesto. */
  const switchQueueRef = useRef<Promise<void>>(Promise.resolve())
  connectionRef.current = connection ?? null
  editorTabsRef.current = editorTabs
  activeEditorTabRef.current = activeEditorTab

  // MRU: la tab appena attivata va in testa; le tab chiuse escono dalla lista
  useEffect(() => {
    const esistenti = new Set(editorTabsRef.current.map(x => x.id))
    const pulita = mruRef.current.filter(id => esistenti.has(id) && id !== activeEditorTab)
    mruRef.current = [activeEditorTab, ...pulita]
  }, [activeEditorTab, editorTabs])

  /**
   * Tastiera dello switcher:
   *  - Alt+PagGiù  → tab successiva nella lista MRU (la prima volta è la PENULTIMA toccata);
   *  - Alt+PagSu   → indietro nella lista (Shift+Alt+PagGiù fa lo stesso);
   *  - rilascio di Alt → si apre la tab evidenziata (come Alt+Tab di Windows);
   *  - Esc → annulla.
   * Alt+Tab non è utilizzabile: è il selettore di finestre del sistema operativo e il browser non lo
   * consegna alla pagina.
   */
  useEffect(() => {
    const chiudi = (apri: boolean) => {
      const corrente = switcherRef.current
      switcherRef.current = null
      setSwitcher(null)
      if (apri && corrente) {
        const id = corrente.ids[corrente.sel]
        if (id) switchEditorTabRef.current(id)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      /**
       * Combinazioni accettate (tutte "libere" nel browser):
       *  - Alt+PagGiù / Alt+PagSu
       *  - Ctrl+Alt+PagGiù / Ctrl+Alt+PagSu  (con AltGr della tastiera italiana, che è Ctrl+Alt)
       * Shift inverte il verso.
       */
      const paginaGiu = e.key === 'PageDown'
      const paginaSu = e.key === 'PageUp'
      const conAlt = e.altKey
      const conAltECtrl = e.altKey && e.ctrlKey
      const avanti = (conAlt || conAltECtrl) && (paginaGiu || (e.shiftKey && paginaSu))
      const indietro = (conAlt || conAltECtrl) && paginaSu
      if (e.key === 'Escape' && switcherRef.current) {
        e.preventDefault()
        chiudi(false)
        return
      }
      if (!avanti && !indietro) return
      e.preventDefault()
      const ordine = ordineMru(editorTabsRef.current.map(x => x.id), mruRef.current)
      if (ordine.length < 2) return
      const sel = prossimaSelezione(ordine.length, switcherRef.current?.sel ?? null, indietro)
      const nuovo = { ids: ordine, sel }
      switcherRef.current = nuovo
      setSwitcher(nuovo)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || e.key === 'AltGraph') chiudi(true)
    }
    const onBlur = () => {
      if (switcherRef.current) chiudi(true)
    }
    /**
     * CAPTURE su DOCUMENT (uno solo!): nessun componente, Monaco compreso, può fermare l'evento prima di
     * noi. Registrarlo anche su window lo farebbe gestire DUE volte per lo stesso tasto (la selezione
     * avanzava di due e con due tab si tornava a quella di partenza).
     */
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  // Salva le tab (ultima query inclusa) a ogni modifica, nella chiave dell'istanza connessa
  useEffect(() => {
    if (tabsInstance) persistTabs(tabsInstance, editorTabs, activeEditorTab)
  }, [editorTabs, activeEditorTab, tabsInstance])

  // Alla chiusura/ricarica della pagina salva subito il contenuto corrente dell'editor
  useEffect(() => {
    const flush = () => {
      if (!tabsInstance) return
      const current = editor?.getValue()
      const tabs =
        current !== undefined
          ? editorTabs.map(t => (t.id === activeEditorTab ? { ...t, sql: current } : t))
          : editorTabs
      persistTabs(tabsInstance, tabs, activeEditorTab)
    }
    window.addEventListener('beforeunload', flush)
    return () => window.removeEventListener('beforeunload', flush)
  }, [editor, editorTabs, activeEditorTab, tabsInstance])

  /** GAMIFICATION: aggiorna le statistiche di lavoro della tab (e le persiste). */
  const updateTabStats = useCallback(
    (tabId: string, fn: (s: QueryStats) => QueryStats) => {
      setTabStats(prev => {
        const current = prev[tabId] ?? loadQueryStats(tabsInstance ?? '', tabId) ?? emptyQueryStats()
        const next = fn(current)
        if (tabsInstance) saveQueryStats(tabsInstance, tabId, next)
        return { ...prev, [tabId]: next }
      })
    },
    [tabsInstance],
  )

  // Sincronizza il contenuto della tab attiva mentre si digita (debounce 600 ms)
  const contentSyncTimer = useRef<number | null>(null)
  const handleContentChange = useCallback(
    (sql: string) => {
      // GAMIFICATION: una modifica = attività (fa crescere tempo e XP della tab)
      updateTabStats(activeEditorTab, s => recordEdit(s, Date.now()))
      if (contentSyncTimer.current !== null) window.clearTimeout(contentSyncTimer.current)
      contentSyncTimer.current = window.setTimeout(() => {
        setEditorTabs(prev => prev.map(t => (t.id === activeEditorTab ? { ...t, sql } : t)))
      }, 600)
    },
    [activeEditorTab, updateTabStats],
  )
  useEffect(() => {
    return () => {
      if (contentSyncTimer.current !== null) window.clearTimeout(contentSyncTimer.current)
    }
  }, [])

  // Quando cambia la tab attiva (o arriva l'editor), mostra il contenuto della tab
  useEffect(() => {
    if (!editor) return
    const tabId = activeEditorTab
    const tab = editorTabs.find(t => t.id === tabId)
    // la tab di ricerca non usa Monaco: niente testo da sincronizzare
    if (tab?.kind === 'search' || tab?.kind === 'xml') return
    if (tab && editor.getValue() !== tab.sql) editor.setValue(tab.sql)
    // Apertura di un oggetto DA UN ERRORE: il cursore va sulla riga indicata da SQL Server,
    // così si vede subito dove ha fallito ("Procedura X, Riga N").
    const pending = pendingRevealRef.current
    if (tab && pending && pending.tabId === tab.id) {
      pendingRevealRef.current = null
      const line = Math.min(Math.max(1, pending.line), editor.getModel()?.getLineCount() ?? pending.line)
      editor.setPosition({ lineNumber: line, column: 1 })
      editor.revealLineInCenter(line)
      editor.focus()
    } else {
      // Riaprendo una tab il cursore NON deve tornare all'inizio: si rimette dove era
      // (posizione, eventuale selezione e scorrimento salvati uscendo da quella tab).
      const salvato = tabCursorsRef.current[tabId]
      if (salvato) {
        if (salvato.selection) editor.setSelection(salvato.selection)
        editor.setScrollTop(salvato.scrollTop, monaco.editor.ScrollType.Immediate)
        editor.setScrollLeft(salvato.scrollLeft, monaco.editor.ScrollType.Immediate)
      }
    }
    return () => {
      // si sta lasciando questa tab: si ricorda dov'era il cursore
      const pos = editor.getPosition()
      if (pos) {
        tabCursorsRef.current[tabId] = {
          selection: editor.getSelection(),
          scrollTop: editor.getScrollTop(),
          scrollLeft: editor.getScrollLeft(),
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, activeEditorTab])

  const saveActiveEditor = useCallback(() => {
    if (!editor) return
    // la tab di RICERCA non ha editor: non c'è niente da salvare (e l'editor non è montato)
    const attivaKind = editorTabs.find(t => t.id === activeEditorTab)?.kind
    if (attivaKind === 'search' || attivaKind === 'xml') return
    setEditorTabs(prev => prev.map(t => (t.id === activeEditorTab ? { ...t, sql: editor.getValue() } : t)))
  }, [editor, activeEditorTab, editorTabs])

  /**
   * Cambia database della connessione (e lo lega alla tab indicata o a quella attiva).
   *
   * SEGNALAZIONE UTENTE: "cambiando tab con il db selezionato legato alla tab, una tab aveva il db
   * sbagliato".
   * Due cause, entrambe risolte qui:
   *  1) il backend, a ogni switch-database, restituisce un NUOVO connectionId e invalida quello
   *     vecchio. Cambiando tab in fretta partivano due switch sovrapposti che si uccidevano la
   *     sessione a vicenda: vinceva l'ultimo risposta arrivata, quindi una tab poteva restare legata a
   *     un database diverso da quello della connessione. Ora le richieste passano da una CODA: una
   *     alla volta, nell'ordine in cui sono state chieste.
   *  2) i risultati di TUTTE le tab venivano azzerati a ogni cambio: ora si buttano solo quelli delle
   *     tab legate al database che si sta lasciando.
   */
  const switchDatabase = useCallback(
    async (database: string, tabId?: string) => {
      if (!connection || database === connection.database) return
      // dentro la coda: ogni switch parte quando il precedente ha finito (e ha aggiornato connection)
      const esegui = async () => {
        const corrente = connectionRef.current
        if (!corrente || database === corrente.database) return
        setBanner(null)
        setLoadingSummary(true)
        try {
          const res = await api.switchDatabase(corrente.connectionId, database)
          setConnection(res)
          connectionRef.current = res
          // risultati: si scartano solo quelli delle tab legate al database VECCHIO
          const dbPrima = corrente.database
          const tabDelVecchio = new Set(
            editorTabsRef.current.filter(t => t.database === dbPrima).map(t => t.id),
          )
          const scarta = <T,>(prev: Record<string, T>): Record<string, T> => {
            const fuori: Record<string, T> = {}
            for (const [k, v] of Object.entries(prev)) if (!tabDelVecchio.has(k)) fuori[k] = v
            return fuori
          }
          setEditorTabs(prev => {
            // 1) le tab dei diagrammi sono legate agli oggetti del database precedente: si chiudono
            // 2) le tab senza database (vecchie, o create prima di connettersi) si legano al database che
            //    stavano mostrando PRIMA di questo cambio: altrimenti cambiando tab non ci si torna più
            const filtrate = prev.filter(t => t.kind !== 'graph')
            const base = filtrate.some(t => t.id === activeEditorTabRef.current) || filtrate.length === 0 ? filtrate : prev
            return base.map(t => {
              const conDb = t.database ? t : { ...t, database: dbPrima }
              if (t.id === (tabId ?? activeEditorTabRef.current)) return { ...conDb, database: res.database }
              return conDb
            })
          })
          setTabResults(scarta)
          setTabSql(scarta)
          setTabResultTab(scarta)
          setTabExecuting({})
          // SEGNALAZIONE (trovata rigenerando gli screenshot su un altro database): il DIAGRAMMA DELLE
          // CHIAMATE restava quello del database precedente — loadCallGraph non ricarica se c'è già un
          // grafo in memoria, quindi dopo il cambio si vedevano i nodi del vecchio database.
          setCallGraph(null)
          setCallGraphError(null)
          setSummary(await api.getSummary(res.connectionId))
        } catch (e) {
          setBanner(e instanceof Error ? e.message : String(e))
        } finally {
          setLoadingSummary(false)
        }
      }
      const coda = switchQueueRef.current.then(esegui, esegui)
      switchQueueRef.current = coda.catch(() => undefined)
      return coda
    },
    [connection, activeEditorTab],
  )
  /** Riferimento stabile a switchEditorTab per l'handler tastiera dello switcher. */
  const switchEditorTabRef = useRef<(id: string) => void>(() => {})
  const switchEditorTab = useCallback(
    (id: string) => {
      if (id === activeEditorTab) return
      const target = editorTabs.find(t => t.id === id)
      saveActiveEditor()
      setActiveEditorTab(id)
      // il DB è legato alla tab: cambia connessione al database di quella tab
      if (target?.database && target.database !== connection?.database) {
        void switchDatabase(target.database, id)
      }
    },
    [activeEditorTab, editorTabs, connection, saveActiveEditor, switchDatabase],
  )
  switchEditorTabRef.current = switchEditorTab

  const newEditorTab = useCallback(
    (
      title?: string,
      sql: string = DEFAULT_SQL,
      database?: string,
      fromFile = false,
      fileHandle: FileSystemFileHandle | null = null,
      fileName?: string,
      /** Dove mettere la nuova tab; se non indicato si usa la preferenza dell'utente. */
      position?: NewTabPosition,
      /**
       * Apre la tab come FIGLIA di quella attiva (voci del tasto destro, link nei messaggi):
       * si inserisce in fondo al gruppo del padre, entro MAX_TAB_DEPTH livelli.
       */
      asChild = false,
    ) => {
      // il progressivo si azzera quando non c'è nessuna tab
      if (editorTabs.length === 0) tabCounter.current = 1
      const n = tabCounter.current++
      // il padre si calcola ORA: al livello massimo la nuova tab diventa una sorella
      const padre = asChild ? childParentFor(editorTabs, activeEditorTab) : undefined
      const tab: EditorTab = {
        id: `tab-${n}`,
        title: title ?? `Query ${n}`,
        sql,
        pinned: false,
        database: database ?? connection?.database ?? '',
        fromFile,
        fileHandle,
        fileName: fileName ?? (fromFile ? title : undefined),
        parentId: padre,
        /**
         * RICHIESTA UTENTE: "quando fai nuova scheda parti con i risultati nascosti, che tanto non ci
         * sono". La visibilità resta una proprietà della TAB (chi la riapre la ritrova come l'ha
         * lasciata), ma una tab APPENA creata non ha risultati da mostrare: parte nascosta e il pannello
         * compare da solo alla prima esecuzione (o con Ctrl+R).
         */
        resultsVisible: false,
      }
      const dove = position ?? newTabPositionRef.current
      setEditorTabs(prev => (padre ? insertTabAsChild(prev, tab, padre) : insertTabAt(prev, tab, activeEditorTab, dove)))
      setActiveEditorTab(tab.id)
      return tab.id
    },
    [editorTabs, activeEditorTab, connection],
  )

  /**
   * VALORE XML IN UNA SCHEDA (richiesta utente: "se il campo è un xml aprimi una scheda che me lo faccia
   * vedere … indentato, ogni nodo con un colore, e che ci possa fare delle ricerche sopra").
   * La scheda vive sopra l'area dell'editor (come ricerca e diagrammi): si tiene aperta accanto alla
   * query e non c'è nessuna finestra modale da chiudere.
   */
  const openXmlTab = useCallback(
    (colonna: string, valore: string) => {
      if (editorTabs.length === 0) tabCounter.current = 1
      const n = tabCounter.current++
      const tab: EditorTab = {
        id: `tab-${n}`,
        title: `XML · ${colonna || 'valore'}`,
        sql: '',
        pinned: false,
        database: editorTabs.find(x => x.id === activeEditorTab)?.database || connection?.database || '',
        resultsVisible: false,
        kind: 'xml',
        xml: { colonna, valore },
      }
      setEditorTabs(prev => insertTabAt(prev, tab, activeEditorTab, 'end'))
      setActiveEditorTab(tab.id)
    },
    [editorTabs, activeEditorTab, connection],
  )

  /**
   * RICERCA GENERALE: si apre in una TAB (come gli altri strumenti), non in una finestra.
   * Se la tab di ricerca esiste già la si riporta in primo piano, senza duplicarla.
   */
  const openSearchTab = useCallback(() => {
    const idx = searchTabIndex(editorTabs)
    if (idx >= 0) {
      switchEditorTab(editorTabs[idx].id)
      return
    }
    saveActiveEditor()
    if (editorTabs.length === 0) tabCounter.current = 1
    const tab: EditorTab = {
      id: `tab-${tabCounter.current++}`,
      title: 'Ricerca',
      icon: '🔎',
      sql: '',
      pinned: false,
      database: connection?.database ?? '',
      kind: 'search',
    }
    setEditorTabs(prev => insertTabAt(prev, tab, activeEditorTab, newTabPositionRef.current))
    setActiveEditorTab(tab.id)
  }, [editorTabs, activeEditorTab, connection, saveActiveEditor, switchEditorTab])

  /**
   * REPORT UTILIZZO TABELLE: si apre in una TAB come la Ricerca (richiesta utente: "la form si
   * apre come le tab"). Se la tab del report esiste già la si riporta in primo piano.
   */
  const openReportTab = useCallback(() => {
    const idx = reportTabIndex(editorTabs)
    if (idx >= 0) {
      switchEditorTab(editorTabs[idx].id)
      return
    }
    saveActiveEditor()
    if (editorTabs.length === 0) tabCounter.current = 1
    const tab: EditorTab = {
      id: `tab-${tabCounter.current++}`,
      title: 'Report tabelle',
      icon: '📊',
      sql: '',
      pinned: false,
      database: connection?.database ?? '',
      kind: 'report',
    }
    setEditorTabs(prev => insertTabAt(prev, tab, activeEditorTab, newTabPositionRef.current))
    setActiveEditorTab(tab.id)
  }, [editorTabs, activeEditorTab, connection, saveActiveEditor, switchEditorTab])

  /** La tab attiva è il pannello di ricerca? (nell'area editor si mostra lui, non Monaco) */
  const activeTabIsSearch = editorTabs.find(t => t.id === activeEditorTab)?.kind === 'search'
  /** La tab attiva è un diagramma delle chiamate? (occupa tutta l'area editor) */
  const activeTabIsGraph = editorTabs.find(t => t.id === activeEditorTab)?.kind === 'graph'
  /** La tab attiva è il report utilizzo tabelle? (anche lui vive in una tab, non in una finestra) */
  const activeTabIsReport = editorTabs.find(t => t.id === activeEditorTab)?.kind === 'report'
  /** In queste tab Monaco non si vede: va nascosto, altrimenti spinge il pannello fuori posto. */
  const activeTabIsXml = editorTabs.find(t => t.id === activeEditorTab)?.kind === 'xml'
  const pannelloAlPostoDiMonaco = activeTabIsSearch || activeTabIsGraph || activeTabIsReport || activeTabIsXml

  /**
   * PANNELLO RISULTATI legato alla TAB ATTIVA: ognuna ricorda se lo vuole visibile o no
   * (Ctrl+R agisce solo su questa). Nelle tab di ricerca/diagramma non c'è: lì lo spazio è
   * tutto del pannello.
   */
  const tabAttiva = editorTabs.find(t => t.id === activeEditorTab)
  const risultatiVisibili = risultatiVisibiliPer(tabAttiva, pannelloAlPostoDiMonaco)
  const setRisultatiVisibili = useCallback(
    (visibile: boolean) => {
      setRisultatiPredefiniti(visibile)
      setEditorTabs(prev => prev.map(t => (t.id === activeEditorTab ? { ...t, resultsVisible: visibile } : t)))
    },
    [activeEditorTab],
  )

  // Ctrl+R (o Cmd+R): nasconde/mostra il pannello dei risultati DELLA TAB ATTIVA
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isToggleResultsShortcut(e)) {
        e.preventDefault()
        setRisultatiVisibili(!risultatiVisibili)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [risultatiVisibili, setRisultatiVisibili])

  // Tornando dalle tab di ricerca/diagramma, Monaco è stato nascosto: si ricalcola la sua
  // impaginazione (altrimenti resta con la larghezza sbagliata e le righe sembrano tagliate).
  useEffect(() => {
    if (!pannelloAlPostoDiMonaco) editor?.layout()
  }, [pannelloAlPostoDiMonaco, editor])

  /** GAMIFICATION: dimentica le statistiche delle tab chiuse. */
  const forgetTabStats = useCallback(
    (ids: string[]) => {
      if (tabsInstance) for (const id of ids) clearQueryStats(tabsInstance, id)
      setTabStats(prev => {
        const c = { ...prev }
        for (const id of ids) delete c[id]
        return c
      })
    },
    [tabsInstance],
  )

  /** Rimuove i dati laterali (risultati, esecuzione, sql…) delle tab chiuse in massa. */
  const dropTabSideData = useCallback((ids: string[]) => {
    const gone = new Set(ids)
    const without = <T,>(m: Record<string, T>): Record<string, T> => {
      const c = { ...m }
      for (const id of gone) delete c[id]
      return c
    }
    setTabResults(without)
    setTabExecuting(without)
    setTabResultTab(without)
    setTabSetsInSequenza(without)
    setTabSql(without)
  }, [])

  /** Chiude le tab indicate (le appuntate restano) e ripulisce i dati laterali. */
  const removeTabs = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return
      const richieste = new Set(ids)
      const daChiudere = editorTabs.filter(t => richieste.has(t.id) && !t.pinned)
      if (daChiudere.length === 0) return
      const gone = new Set(daChiudere.map(t => t.id))
      dropTabSideData([...gone])
      forgetTabStats([...gone])
      setEditorTabs(prev => {
        const next = sanitizeTabParents(prev.filter(t => !gone.has(t.id)))
        if (next.length === 0) {
          setActiveEditorTab('') // tutte chiuse: stato vuoto, il prossimo progressivo riparte da 1
          return []
        }
        if (activeEditorTab && gone.has(activeEditorTab)) {
          const idx = prev.findIndex(t => t.id === activeEditorTab)
          setActiveEditorTab(next[Math.min(idx, next.length - 1)].id)
        }
        return next
      })
    },
    [editorTabs, activeEditorTab, dropTabSideData, forgetTabStats],
  )

  /**
   * Chiude una tab. Se ha figlie ancora aperte NON chiude subito: chiede se chiudere anche
   * loro (richiesta utente), perché il ramo resterebbe altrimenti appeso a una tab sparita.
   */
  const closeEditorTab = useCallback(
    (id: string) => {
      const figlie = descendants(editorTabs, id)
      if (figlie.length > 0) {
        setCloseConfirm({ id, childIds: figlie.map(t => t.id) })
        return
      }
      removeTabs([id])
    },
    [editorTabs, removeTabs],
  )

  /** Applica un'azione di chiusura multipla (menu tasto destro) della tab `anchorId`. */
  const applyTabClosePlan = useCallback(
    (anchorId: string, mode: TabCloseMode) => {
      if (!editorTabs.some(t => t.id === anchorId)) {
        setTabMenu(null)
        return
      }
      const plan = buildTabClosePlan(editorTabs, anchorId, mode)
      setTabMenu(null)
      if (plan.removedIds.length === 0) return
      dropTabSideData(plan.removedIds)
      forgetTabStats(plan.removedIds)
      // le figlie di una tab chiusa in blocco non restano appese a un padre sparito
      setEditorTabs(sanitizeTabParents(plan.kept))
      setActiveEditorTab(prev => (prev && plan.removedIds.includes(prev) ? plan.focusId : prev))
    },
    [editorTabs, dropTabSideData, forgetTabStats],
  )

  /**
   * GERARCHIA: livello di ogni tab (0 = principale). Si calcola una volta per insieme di tab:
   * le figlie rientrano sotto la loro principale, fino a MAX_TAB_DEPTH livelli.
   */
  const livelliTab = useMemo(() => {
    const m = new Map<string, number>()
    for (const t of editorTabs) m.set(t.id, tabDepth(editorTabs, t.id))
    return m
  }, [editorTabs])

  /**
   * BARRA delle tab: i GRUPPI stanno consecutivi — il padre per primo, subito dopo i suoi figli —
   * e si va a capo solo quando non c'è più spazio (richiesta utente: "i padri devono stare in alto
   * e non in basso"; prima ogni livello apriva una riga propria sotto la madre).
   */
  // Tab in overflow: a capo automatico su due righe, poi l'elenco "»".
  const righeTabRef = useRef(2)
  righeTabRef.current = 2

  /** Esc chiude la richiesta "chiudo anche le figlie?" senza fare nulla. */
  useEffect(() => {
    if (!closeConfirm) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCloseConfirm(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeConfirm])

  const measureTabOverflow = useCallback(() => {
    const el = wrapRef.current
    if (!el) return
    const tab = [...el.querySelectorAll<HTMLElement>('.sql-tab')]
    if (tab.length === 0) {
      setTabOverflow(false)
      setOverflowOpen(false)
      el.style.maxHeight = ''
      return
    }
    // Righe REALI: le figlie occupano righe dedicate, quindi non basta contare le tab.
    // Si raggruppa per coordinata `top` e si tiene il fondo maggiore di ogni riga.
    const perRiga = new Map<number, number>()
    for (const t of tab) {
      const r = t.getBoundingClientRect()
      const chiave = Math.round(r.top)
      perRiga.set(chiave, Math.max(perRiga.get(chiave) ?? r.bottom, r.bottom))
    }
    const righe = [...perRiga.entries()].sort((a, b) => a[0] - b[0])
    const tenute = righe.slice(0, righeTabRef.current)
    const altezza = Math.round(tenute[tenute.length - 1][1] - tenute[0][0])
    const clipped = righe.length > righeTabRef.current
    el.style.maxHeight = clipped ? `${altezza}px` : ''
    setTabOverflow(clipped)
    if (!clipped) setOverflowOpen(false)
  }, [])
  useLayoutEffect(() => {
    measureTabOverflow()
  }, [measureTabOverflow, editorTabs])
  useLayoutEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver(measureTabOverflow)
    ro.observe(el)
    return () => ro.disconnect()
  }, [measureTabOverflow])

  /** Salva titolo, descrizione e icona della tab in modifica. */
  const saveTabDescription = useCallback(() => {
    if (!descEditingTab) return
    const clean = descDraft.trim()
    const newTitle = titleDraft.trim()
    const icon = normalizeTabIcon(iconDraft)
    setEditorTabs(prev =>
      prev.map(t =>
        t.id === descEditingTab
          ? {
              ...t,
              // titolo vuoto → resta quello attuale
              title: newTitle || t.title,
              titleCustom: newTitle && newTitle !== t.title ? true : t.titleCustom,
              description: clean || undefined,
              icon,
            }
          : t,
      ),
    )
    setDescEditingTab(null)
  }, [descEditingTab, descDraft, titleDraft, iconDraft])

  const togglePin = useCallback((id: string) => {
    setEditorTabs(prev => {
      const t = prev.find(x => x.id === id)
      if (!t) return prev
      const others = prev.filter(x => x.id !== id)
      const updated = { ...t, pinned: !t.pinned }
      if (updated.pinned) {
        // appunta: sposta in testa al gruppo delle appuntate
        const firstUnpinned = others.findIndex(x => !x.pinned)
        const insertAt = firstUnpinned === -1 ? others.length : firstUnpinned
        return [...others.slice(0, insertAt), updated, ...others.slice(insertAt)]
      }
      // togli il pin: va in fondo
      return [...others, updated]
    })
  }, [])

  const moveTab = useCallback((fromId: string, toId: string) => {
    if (fromId === toId) return
    // trascinare una tab la STACCA dal padre (torna "in prima linea") e si porta le figlie
    setEditorTabs(prev => moveTabSubtree(prev, fromId, toId))
  }, [])

  const handleConnected = useCallback(
    async (res: ConnectResponse) => {
      setConnection(res)
      /**
       * Il backend si connette lo stesso anche se il DATABASE SALVATO non c'è più (tipico quando un
       * database viene spostato su un'altra istanza): ripiega su 'master' e lo dice nel messaggio.
       * Il messaggio va MOSTRATO, altrimenti ci si ritrova su master senza capire perché.
       */
      if (res.message && !/^Connessione riuscita\.?$/i.test(res.message)) {
        setNota({ testo: res.message, tono: 'info', chiave: 'database-cambiato' })
      }
      // tab e query sono salvate PER ISTANZA SQL: carica quelle dell'istanza appena connessa
      setTabsInstance(res.server)
      const persisted = loadPersistedTabs(res.server)
      // i legami padre/figlia salvati possono puntare a tab non più esistenti: si ripuliscono
      const persistedTabs = persisted ? sanitizeTabParents(persisted.tabs) : []
      /**
       * SEGNALAZIONE UTENTE: "il database selezionato deve essere collegato alla tab: cambiando tab,
       * associata a un altro db, non ha cambiato la combo col db precedentemente associato a questa
       * tab". La causa era una tab con `database` VUOTO (creata prima di connettersi, o salvata da una
       * sessione precedente): al cambio tab il controllo `if (t.database && …)` non scattava e la combo
       * restava sul database dell'altra tab. Qui il database diventa ESPLICITO su ogni tab appena
       * connessa, così ogni tab ha il suo e ci si può tornare.
       */
      const conDatabase = (t: EditorTab): EditorTab => (t.database ? t : { ...t, database: res.database })
      setEditorTabs(persisted ? persistedTabs.map(conDatabase) : [conDatabase(firstTab())])
      setActiveEditorTab(persistedTabs.some(t => t.id === persisted?.active) ? persisted!.active : 'tab-1')
        // nuova connessione: i risultati delle tab appartenevano al DB precedente
        setTabResults({})
        setTabExecuting({})
        setTabResultTab({})
        setTabSql({})
      setLoadingSummary(true)
      try {
        setSummary(await api.getSummary(res.connectionId))
      } catch (e) {
        setBanner(e instanceof Error ? e.message : String(e))
      } finally {
        setLoadingSummary(false)
      }
      try {
        setAiStatus(await api.autocompleteStatus(res.connectionId))
      } catch {
        setAiStatus(null)
      }
      /**
       * SEGNALAZIONE UTENTE: "al ricaricamento della pagina, anche se la combo ha un db impostato,
       * effettivamente non lo è: la tree dà i dati di master e una query non trova le tabelle".
       *
       * Le tab vengono ripristinate con il LORO database, ma la connessione appena aperta è su quello
       * della login salvata (spesso master): senza questo riallineamento combo e sessione dicono cose
       * diverse. Si cambia database sulla connessione nuova (e si rilegge lo schema). Se il database
       * non c'è più su questa istanza si resta su quello della login e lo si dice.
       */
      const dbTab = (persistedTabs.find(x => x.id === (persistedTabs.some(y => y.id === persisted?.active) ? persisted!.active : 'tab-1')) ?? persistedTabs[0])?.database
      if (dbTab && dbTab !== res.database) {
        try {
          const res2 = await api.switchDatabase(res.connectionId, dbTab)
          setConnection(res2)
          connectionRef.current = res2
          setSummary(await api.getSummary(res2.connectionId))
        } catch (e) {
          setNota({
            testo: `Il database "${dbTab}" non è disponibile su questa istanza: si resta su "${res.database}". ${e instanceof Error ? e.message : ''}`.trim(),
            tono: 'info',
            chiave: 'database-cambiato',
          })
          setEditorTabs(prev => prev.map(x => ({ ...x, database: res.database })))
        }
      }
    },
    [],
  )

  const ultimoControlloRef = useRef<Record<string, number>>({})
  /**
   * CONTROLLO "VERSIONE VECCHIA": rilegge la definizione dal database e la confronta con la
   * versione di partenza della tab (al massimo ogni 5 s per tab, per non tempestare il backend;
   * con `forza` si controlla subito, es. dopo un'esecuzione).
   *
   * IMPORTANTE: se il testo della tab COINCIDE con la definizione sul database non c'è nessuna
   * versione vecchia — quella versione l'ha scritta la tab stessa (tipico dopo aver eseguito da qui
   * il CREATE OR ALTER). In quel caso si aggiorna la versione di partenza e l'avviso non compare
   * (segnalazione utente: "dopo che la eseguo però una store mi dice Stai lavorando da una versione
   * vecchia…").
   */
  const controllaVersioneOggetto = useCallback(
    /**
     * @param testoEseguito testo DAVVERO eseguito (dopo un'esecuzione): il testo della tab viene
     *   salvato con un debounce, quindi subito dopo F5 `tab.sql` potrebbe essere ancora il vecchio.
     */
    async (tabId: string, forza = false, testoEseguito?: string) => {
      const tab = editorTabs.find(t => t.id === tabId)
      const ref = tab?.objectRef
      if (!connection || !tab || !ref) return
      if (!forza && Date.now() - (ultimoControlloRef.current[tabId] ?? 0) < 5000) return
      try {
        const { definition } = await api.getObjectDefinition(connection.connectionId, ref.schema, ref.name)
        ultimoControlloRef.current[tabId] = Date.now()
        // testo che la tab avrebbe ADESSO dal database (stessa trasformazione usata all'apertura:
        // CREATE OR ALTER per la "Modifica", definizione grezza per "Apri")
        const atteso = testoPerLaTab(ref.modo ?? 'alter', definition, toCreateOrAlterStatement)
        // la tab è ALLINEATA al database? (si ignorano solo gli spazi in coda)
        const allineata = stessaDefinizione(testoEseguito ?? tab.sql, atteso)
        const baseHash = allineata ? improntaDefinizione(atteso) : ref.baseHash
        const stale = allineata ? false : versioneSuperata(ref.baseHash, atteso)
        setEditorTabs(prev =>
          prev.map(t => (t.id === tabId && t.objectRef ? { ...t, objectRef: { ...t.objectRef, baseHash, stale } } : t)),
        )
      } catch {
        /* il controllo e' un di piu': se il backend non risponde non si avvisa nulla */
      }
    },
    [connection, editorTabs],
  )

  const handleExecute = useCallback(
    async (sql: string) => {
      if (!connection) return
      // drago e fuoco compaiono SOLO con PRINT 'drago' / PRINT 'fuoco' nella query
      const magic = detectPrintMagic(sql)
      if (magic === 'drago') {
        // il drago si nutre a ogni evocazione (max 100, persistito)
        setDragonLevel(prev => {
          const next = nextDragonLevel(prev)
          try {
            localStorage.setItem('sql-intelli:dragon', String(next))
          } catch {
            /* ignora */
          }
          return next
        })
        summonDragon()
      } else if (magic === 'fuoco') {
        setFireTick(t => t + 1)
      }
      // eseguendo una query i risultati compaiono sempre, anche se nascosti con Ctrl+R
      setRisultatiVisibili(true)
      // il risultato va alla tab ATTIVA al momento dell'esecuzione
      const tabId = activeEditorTab
      if (!tabId) return
      setTabSql(prev => ({ ...prev, [tabId]: sql }))
      /**
       * PRIMA di eseguire si svuota il pannello dei risultati (richiesta utente: "quando eseguo una query,
       * prima di eseguirla pulisci il pannello dei result") e si mostra lo stato "Esecuzione in corso…":
       * così non restano a video i risultati della query precedente.
       */
      setTabResults(prev => {
        if (!(tabId in prev)) return prev
        const next = { ...prev }
        delete next[tabId]
        return next
      })
      setTabExecuting(prev => ({ ...prev, [tabId]: true }))
      setBanner(null)
      try {
        const r = await api.execute(connection.connectionId, sql)
        setTabResults(prev => ({ ...prev, [tabId]: r }))
        // GAMIFICATION: esecuzione riuscita o con errore (+ durata)
        updateTabStats(tabId, s => recordExecution(s, r.elapsedMs, !r.error, Date.now()))
        // senza SELECT (solo PRINT/messaggi) si apre la schermata dei print
        setTabResultTab(prev => ({ ...prev, [tabId]: chooseResultTab(r) }))
        // TRANSAZIONE ANCORA APERTA: la sessione SQL resta aperta fra un'esecuzione e l'altra (come
        // in SSMS), quindi se una transazione è rimasta aperta le modifiche non sono salvate: lo si
        // dice con la striscia in alto, che si vede anche con la griglia dei risultati aperta.
        if (r.trancount && r.trancount > 0) {
          const quante = r.trancount === 1 ? '1 transazione aperta' : `${r.trancount} transazioni annidate aperte`
          setNota({
            testo: `⚠ ${quante}: le modifiche NON sono salvate. Chiudila con COMMIT TRANSACTION oppure ROLLBACK TRANSACTION.`,
            tono: 'attenzione',
            chiave: 'transazione',
          })
        } else {
          // la transazione è stata chiusa: via la striscia (se era quella)
          setNota(n => (n?.chiave === 'transazione' ? null : n))
        }
        // Se questa tab modifica un oggetto: se l'esecuzione ha applicato PROPRIO il testo della
        // tab (CREATE OR ALTER eseguito da qui) la versione di partenza si aggiorna e non compare
        // nessun avviso di "versione vecchia" (lo fa controllaVersioneOggetto, che riconosce
        // l'allineamento tab↔database confrontando il testo ESEGUITO).
        if (!r.error) void controllaVersioneOggetto(tabId, true, sql)
        /**
         * LA QUERY HA CAMBIATO DATABASE (richiesta utente: "se dalla esecuzione della query viene
         * cambiato il database, la combo si deve aggiornare e spostare sul db che imposta la query").
         * Con "USE [altro_db]" la SESSIONE si sposta lì: il backend restituisce il database attivo dopo
         * l'esecuzione. Qui si allinea tutto il resto, senza un nuovo switch (il connectionId è lo
         * stesso: la sessione è già sul database giusto):
         *  - il database della connessione;
         *  - il database della TAB che ha eseguito (la combo segue la tab, quindi si sposta da sola);
         *  - lo schema (tabelle/colonne/routine del nuovo database) e il diagramma delle chiamate.
         */
        const dbDopo = r.database ?? null
        if (dbDopo && dbDopo !== connection.database) {
          setConnection(prev => (prev ? { ...prev, database: dbDopo } : prev))
          if (connectionRef.current) connectionRef.current = { ...connectionRef.current, database: dbDopo }
          setEditorTabs(prev => prev.map(t => (t.id === tabId ? { ...t, database: dbDopo } : t)))
          setCallGraph(null)
          setCallGraphError(null)
          setNota({
            testo: `La query ha impostato il database ${dbDopo}: combo e schema aggiornati.`,
            tono: 'info',
            chiave: 'database-cambiato',
          })
          try {
            setLoadingSummary(true)
            setSummary(await api.getSummary(connection.connectionId))
          } catch {
            /* lo schema si può ricaricare a mano con "Aggiorna schema" */
          } finally {
            setLoadingSummary(false)
          }
        }
      } catch (e) {
        // errore di trasporto/API: conta come esecuzione fallita
        updateTabStats(tabId, s => recordExecution(s, 0, false, Date.now()))
        setBanner(e instanceof Error ? e.message : String(e))
      } finally {
        setTabExecuting(prev => ({ ...prev, [tabId]: false }))
      }
    },
    [connection, activeEditorTab, updateTabStats, controllaVersioneOggetto],
  )

  const handleDisconnect = useCallback(async () => {
    if (connection) {
      try {
        await api.disconnect(connection.connectionId)
      } catch {
        /* ignora */
      }
    }
    setConnection(null)
    setSummary(null)
    setCallGraph(null)
    setTabResults({})
    setTabExecuting({})
    setTabResultTab({})
    setTabSql({})
    setBanner(null)
    setAiStatus(null)
    setEditor(null)
  }, [connection])

  /**
   * Auto-riparazione dello schema: se i metadati non sono disponibili (es. backend
   * riavviato → sessione scaduta) l'intellisense resta senza tabelle/colonne.
   * Si riprova a caricarli alcune volte; poi si mostra l'errore e si smette.
   *
   * NOTA: l'effetto NON deve dipendere da `loadingSummary` (che lui stesso cambia):
   * altrimenti il cleanup annulla la richiesta in corso e lo stato resta "in
   * caricamento" per sempre, lasciando l'editor senza schema (bug introdotto e
   * corretto). Il ri-tentativo è pilotato da `summaryRetryTick`.
   */
  const summaryRetries = useRef(0)
  const [summaryRetryTick, setSummaryRetryTick] = useState(0)
  const [summaryReloading, setSummaryReloading] = useState(false)

  /** Aggiorna lo schema: rilegge i metadati dal database (pulsante o Ctrl+Shift+R).
   *  Forza il backend a buttare via la sua cache e azzera il grafo delle chiamate, così
   *  l'albero laterale e il diagramma non restano quelli di prima. */
  const reloadSummary = useCallback(async () => {
    if (!connection) return
    setSummaryReloading(true)
    setBanner(null)
    try {
      const s = await api.getSummary(connection.connectionId, true)
      setSummary(s)
      setCallGraph(null) // il diagramma va riletto: nel frattempo le routine possono essere cambiate
      summaryRetries.current = 0
      console.log(`[schema] aggiornato: ${s.tables.length} tabelle, ${s.views.length} viste, ${s.procedures.length} routine`)
    } catch (e) {
      setBanner(`Schema non aggiornato: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSummaryReloading(false)
    }
  }, [connection])

  // Ctrl+Shift+R (o Cmd+Shift+R): aggiorna lo schema, come il "Refresh Local Cache" di SSMS.
  // Nel browser la stessa combinazione ricaricherebbe la pagina ignorando la cache: il
  // preventDefault è quello che la rende utilizzabile qui (verificato: la pagina non si ricarica).
  // L'effetto sta DOPO la definizione di reloadSummary (prima sarebbe in TDZ → pagina bianca).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isRefreshSchemaShortcut(e)) return
      e.preventDefault()
      void reloadSummary()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [reloadSummary])

  useEffect(() => {
    if (!connection || summary) return
    let cancelled = false
    const timer = window.setTimeout(async () => {
      if (cancelled) return
      setLoadingSummary(true)
      try {
        const s = await api.getSummary(connection.connectionId)
        if (cancelled) return
        setSummary(s)
        summaryRetries.current = 0
      } catch (e) {
        if (cancelled) return
        summaryRetries.current += 1
        const msg = e instanceof Error ? e.message : String(e)
        if (summaryRetries.current < 3) {
          setBanner(`Schema non caricato (${msg}). Nuovo tentativo…`)
          setSummaryRetryTick(t => t + 1) // pianifica il prossimo tentativo
        } else {
          summaryRetries.current = 0
          setBanner(`Schema non caricato: ${msg}. Riconnettiti per i suggerimenti su tabelle e colonne.`)
        }
      } finally {
        setLoadingSummary(false)
      }
    }, 2500)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [connection, summary, summaryRetryTick])

  // NOTA: non c'è più un "inserisci nella tab attiva" dalla treeview (richiesta utente): i comandi
  // del tasto destro offrono "Copia negli appunti" e "Apri in nuova tab".

  /** Cambia database dalla combo/treeview: lega il db alla tab attiva. */
  const handleSwitchDatabase = useCallback(
    (database: string) => {
      void switchDatabase(database)
    },
    [switchDatabase],
  )

  /** Apre la preview (SELECT TOP 100 *) in una nuova tab dell'editor. */
  const handlePreviewInEditor = useCallback(
    (sql: string) => {
      newEditorTab(undefined, sql)
    },
    [newEditorTab],
  )

  /**
   * Apre uno script generato (CREATE/MERGE) in una nuova tab con titolo.
   * Con `asChild` (voci del tasto destro) la tab nasce FIGLIA di quella attiva.
   */
  const handleOpenScript = useCallback(
    (title: string, sql: string, asChild = false) => {
      newEditorTab(title, sql, connection?.database, false, null, undefined, undefined, asChild)
    },
    [newEditorTab, connection],
  )

  /**
   * Apre una stored procedure / funzione / vista / trigger: 'alter' genera CREATE OR ALTER,
   * 'open' la definizione CREATE. Con `revealLine` il cursore va subito su quella riga della
   * definizione (serve agli errori: "Procedura X, Riga N").
   */
  const handleOpenObject = useCallback(
    async (
      _kind: 'procedure' | 'function' | 'view' | 'trigger',
      schema: string,
      name: string,
      mode: 'alter' | 'open',
      revealLine?: number,
      /** Apre la tab come FIGLIA di quella attiva (voci del tasto destro, link negli errori). */
      asChild = false,
    ) => {
      if (!connection) return
      setBanner(null)
      try {
        // L'OGGETTO ERA GIA' APERTO? Non si duplica la tab: si va su quella esistente e lo si dice
        // (richiesta utente: "mostrami se ce n'era gia' una aperta").
        const giaAperta = trovaTabOggetto(editorTabs, schema, name)
        if (giaAperta) {
          setActiveEditorTab(giaAperta.id)
          setNota({
            testo: `«${etichettaOggetto(schema, name)}» era gia' aperta (${quandoAperta(
              giaAperta.objectRef?.openedAt ?? Date.now(),
            )}): sei sulla tab esistente${giaAperta.objectRef?.stale ? ' — ATTENZIONE: sul database e\' cambiata' : ''}.`,
            tono: giaAperta.objectRef?.stale ? 'attenzione' : 'info',
          })
          return
        }
        const { definition } = await api.getObjectDefinition(connection.connectionId, schema, name)
        const sql = mode === 'alter' ? toCreateOrAlterStatement(definition) : definition
        // il titolo della tab e' il NOME dell'oggetto (richiesta utente): la "Modifica" si
        // riconosce dal contenuto (CREATE OR ALTER) e dalla tooltip della tab
        const title = schema === 'dbo' ? name : `${schema}.${name}`
        const tabId = newEditorTab(title, sql, connection?.database, false, null, undefined, undefined, asChild)
        // VERSIONE DI PARTENZA: si memorizza l'impronta del TESTO messo nella tab, cosi' poi si
        // puo' capire se sul database e' cambiata (e non sovrascrivere una versione nuova).
        const ref = nuovoObjectRef(schema, name, _kind, mode, sql)
        setEditorTabs(prev => prev.map(t => (t.id === tabId ? { ...t, objectRef: ref } : t)))
        // la riga si applica DOPO che la tab e' attiva: l'effetto che carica il testo la usa
        if (revealLine && revealLine > 0) pendingRevealRef.current = { tabId, line: revealLine }
      } catch (e) {
        setBanner(e instanceof Error ? e.message : String(e))
      }
    },
    [connection, editorTabs, newEditorTab],
  )

  // La nota ("era gia' aperta") si chiude da sola dopo 8 secondi.
  useEffect(() => {
    if (!nota) return
    const t = window.setTimeout(() => setNota(null), 8000)
    return () => window.clearTimeout(t)
  }, [nota])

  /**
   * F5 GLOBALE (richiesta utente: "se non ho il focus sulla scheda mi ricarica tutta la pagina").
   *
   * Con il fuoco sull'editor ci pensa già Monaco (registra anche l'uso delle tabelle); negli altri
   * casi — albero laterale, griglie dei risultati, pulsanti — il tasto arrivava al browser e
   * RICARICAVA l'app, perdendo il lavoro. Qui lo si prende a livello di finestra e si esegue la
   * selezione (o tutto il testo) della tab attiva, esattamente come il pulsante "Esegui".
   * Senza connessione (schermata di login) si lascia fare al browser; nelle tab di ricerca e nei
   * diagrammi F5 non esegue niente ma viene comunque fermato, per non perdere lo stato.
   */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const f5 = e.key === 'F5' || e.keyCode === 116
      if (!f5 || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
      if (!connection) return
      // con il fuoco nell'editor F5 è già gestito da Monaco (e registra l'uso delle tabelle)
      if (editor?.hasTextFocus()) return
      e.preventDefault()
      e.stopPropagation()
      const tab = editorTabs.find(t => t.id === activeEditorTab)
      // ricerca / diagramma / report: niente da eseguire, ma il tasto non deve ricaricare la pagina
      if (!tab || (tab.kind && tab.kind !== 'query')) return
      const model = editor?.getModel()
      const sel = model ? editor?.getSelection() : null
      const selected = model && sel && !sel.isEmpty() ? model.getValueInRange(sel) : null
      const sql = pickSqlToExecute(selected, model?.getValue() ?? tab.sql)
      if (sql.trim()) void handleExecute(sql)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [connection, editorTabs, activeEditorTab, editor, handleExecute])

  /**
   * CONTROLLO "VERSIONE VECCHIA": rilegge la definizione dal database e la confronta con la
   * versione di partenza della tab (al massimo ogni 5 s per tab, per non tempestare il backend;
   * con `forza` si controlla subito, es. dopo un'esecuzione). Vedi la definizione completa sopra:
   * se la tab è ALLINEATA al database non si segnala nulla e la versione di partenza si aggiorna.
   */
  useEffect(() => {
    const tab = editorTabs.find(t => t.id === activeEditorTab)
    if (!connection || !tab?.objectRef) return
    const attesa = 5000 - (Date.now() - (ultimoControlloRef.current[tab.id] ?? 0))
    // controllo fatto da poco su questa tab: si RIPROGRAMMA (non si perde l'occasione)
    if (attesa > 0) {
      const t = window.setTimeout(() => void controllaVersioneOggetto(tab.id, true), attesa)
      return () => window.clearTimeout(t)
    }
    void controllaVersioneOggetto(tab.id)
  }, [activeEditorTab, editorTabs, connection, controllaVersioneOggetto])

  /**
   * RICARICA DAL DATABASE (dal banner "versione vecchia"): rilegge la definizione, la rimette
   * nella tab e aggiorna la versione di partenza. Se nel frattempo si e' modificato il testo si
   * chiede conferma: si sta per sovrascrivere il lavoro in corso.
   */
  /**
   * ANTEPRIMA DELLE MODIFICHE (richiesta utente: "fai anteprima delle modifiche").
   *
   * Da un UPDATE/DELETE costruisce la SELECT che mostra le righe che verrebbero toccate — con la
   * STESSA FROM/JOIN/WHERE scritta dall'utente — e la esegue nel pannello dei risultati. Nulla viene
   * modificato: il testo nello statement vero non viene toccato.
   */
  const anteprimaModifiche = useCallback(() => {
    if (!connection) return
    const model = editor?.getModel()
    const pos = editor?.getPosition()
    const testo = model?.getValue() ?? ''
    const sel = model ? editor?.getSelection() : null
    const selezionato = model && sel && !sel.isEmpty() ? model.getValueInRange(sel) : null
    let statement = selezionato ?? testo
    if (!selezionato && model && pos) {
      const { inizio, fine } = statementAttorno(testo, model.getOffsetAt(pos))
      statement = testo.slice(inizio, fine)
    }
    const anteprima = costruisciAnteprima(statement, summary)
    if (!anteprima) {
      setNota({
        testo: "L'anteprima vale per un UPDATE o un DELETE: metti il cursore su uno di questi statement.",
        tono: 'info',
      })
      return
    }
    setNota({
      testo: `Anteprima di ${anteprima.tipo === 'update' ? 'UPDATE' : 'DELETE'} su «${anteprima.tabella}»: le righe nel pannello sono quelle che verrebbero modificate (nulla è stato toccato).`,
      tono: 'info',
    })
    void handleExecute(anteprima.sql)
  }, [connection, editor, handleExecute, summary])

  /**
   * PIANO DI ESECUZIONE (richiesta utente: "piano di esecuzione + indice suggerito").
   *
   * Chiede a SQL Server il piano STIMATO dello statement sotto il cursore (o della selezione):
   * SHOWPLAN_XML non esegue la query, quindi nessun dato viene letto o modificato. Il pannello mostra
   * gli operatori e, se SQL Server ne propone, gli indici mancanti con lo script CREATE INDEX pronto.
   */
  const mostraPiano = useCallback(async () => {
    if (!connection) return
    const model = editor?.getModel()
    const pos = editor?.getPosition()
    const testo = model?.getValue() ?? ''
    const sel = model ? editor?.getSelection() : null
    const selezionato = model && sel && !sel.isEmpty() ? model.getValueInRange(sel) : null
    let statement = selezionato ?? testo
    if (!selezionato && model && pos) {
      const { inizio, fine } = statementAttorno(testo, model.getOffsetAt(pos))
      statement = testo.slice(inizio, fine)
    }
    if (!statement.trim()) return
    setPianoAperto(true)
    setPianoInCorso(true)
    setPianoErrore(null)
    setPiano(null)
    setPianoAltri(0)
    try {
      const r = await api.executionPlan(connection.connectionId, statement)
      if (r.error) {
        setPianoErrore(r.error)
        return
      }
      const piani = r.plans ?? []
      if (piani.length === 0) {
        setPianoErrore('SQL Server non ha restituito un piano per questo statement.')
        return
      }
      const analizzato = analizzaPiano(piani[0])
      setPianoAltri(Math.max(0, piani.length - 1))
      if (!analizzato) setPianoErrore('Il piano restituito non è leggibile.')
      else setPiano(analizzato)
    } catch (e) {
      setPianoErrore(e instanceof Error ? e.message : String(e))
    } finally {
      setPianoInCorso(false)
    }
  }, [connection, editor])

  const ricaricaOggettoNellaTab = useCallback(async () => {
    const tab = editorTabs.find(t => t.id === activeEditorTab)
    const ref = tab?.objectRef
    if (!connection || !tab || !ref) return
    try {
      const { definition } = await api.getObjectDefinition(connection.connectionId, ref.schema, ref.name)
      const modificato = improntaDefinizione(tab.sql) !== ref.baseHash
      if (modificato && !window.confirm('La tab e\' stata modificata: sovrascriverla con la versione del database?')) {
        return
      }
      const sql = testoPerLaTab(ref.modo ?? 'alter', definition, toCreateOrAlterStatement)
      setEditorTabs(prev =>
        prev.map(t =>
          t.id === tab.id
            ? { ...t, sql, objectRef: nuovoObjectRef(ref.schema, ref.name, ref.kind, ref.modo ?? 'alter', sql) }
            : t,
        ),
      )
      editor?.setValue(sql)
      setNota({ testo: `«${etichettaOggetto(ref.schema, ref.name)}» ricaricata dal database.`, tono: 'info' })
    } catch (e) {
      setBanner(e instanceof Error ? e.message : String(e))
    }
  }, [activeEditorTab, connection, editor, editorTabs])

  /** IGNORA l'avviso di versione vecchia per questa tab (smette di segnalarlo). */
  const ignoraVersioneVecchia = useCallback(() => {
    const id = activeEditorTab
    setEditorTabs(prev =>
      prev.map(t => (t.id === id && t.objectRef ? { ...t, objectRef: { ...t.objectRef, stale: false } } : t)),
    )
    setNota(null)
  }, [activeEditorTab])

  /**
   * DIAGRAMMA CHIAMATE: apre la finestra con i legami della routine indicata.
   * I legami di tutto il database si leggono una volta sola (sono ~1700 in WSBRITVIC) e
   * restano in memoria: ricentrare il diagramma o cambiare direzione non richiede il backend.
   */
  const loadCallGraph = useCallback(
    async (force = false) => {
      if (!connection) return
      if (!force && callGraph) return
      setCallGraphLoading(true)
      setCallGraphError(null)
      try {
        setCallGraph(await api.getRoutineCallGraph(connection.connectionId))
      } catch (e) {
        setCallGraphError(e instanceof Error ? e.message : String(e))
      } finally {
        setCallGraphLoading(false)
      }
    },
    [connection, callGraph],
  )

  /**
   * DIAGRAMMA CHIAMATE: si apre in una TAB (come la ricerca), una per routine: riaprendo lo
   * stesso diagramma si torna sulla tab esistente senza duplicarla.
   */
  const openCallGraph = useCallback(
    /**
     * `asChild` (default true): il diagramma nasce FIGLIO della tab attiva quando lo si apre da un
     * link/tasto destro dentro l'editor o dalla ricerca; dal pannello a SINISTRA invece è una tab
     * principale (richiesta utente: "se la apro dalla ricerca dal pannello a sinistra non deve
     * essere figlia di nessuno").
     */
    (schema: string, name: string, kind: 'procedure' | 'function', asChild = true) => {
      void loadCallGraph()
      const routine = { schema, name, kind }
      const idx = graphTabIndex(editorTabs, routine)
      if (idx >= 0) {
        switchEditorTab(editorTabs[idx].id)
        return
      }
      saveActiveEditor()
      if (editorTabs.length === 0) tabCounter.current = 1
      const titolo = schema === 'dbo' ? name : `${schema}.${name}`
      const tab: EditorTab = {
        id: `tab-${tabCounter.current++}`,
        title: `Diagramma: ${titolo}`,
        icon: '📈',
        sql: '',
        pinned: false,
        database: connection?.database ?? '',
        kind: 'graph',
        routine,
      }
      // FIGLIA della tab attiva quando lo si apre da un link/tasto destro o dalla ricerca;
      // principale quando arriva dal pannello a sinistra.
      const padre = asChild ? childParentFor(editorTabs, activeEditorTab) : undefined
      setEditorTabs(prev => (padre ? insertTabAsChild(prev, tab, padre) : insertTabAt(prev, tab, activeEditorTab, newTabPositionRef.current)))
      setActiveEditorTab(tab.id)
    },
    [loadCallGraph, editorTabs, activeEditorTab, connection, saveActiveEditor, switchEditorTab],
  )
  /**
   * Apre un oggetto citato in un messaggio di errore, con lo stesso risultato del tasto destro
   * nell'albero: "Modifica" (CREATE OR ALTER) per routine, viste e trigger; per le tabelle lo
   * script CREATE, che è l'unico modo di "aprirne la definizione".
   */
  const openObjectFromError = useCallback(
    (o: ErrorObjectRef) => {
      if (o.kind === 'table') {
        const t = summary?.tables.find(x => x.name.toLowerCase() === o.name.toLowerCase())
        if (t) handleOpenScript(`CREATE ${o.schema}.${o.name}`, scriptCreateTable(t, {}, connection?.database), true)
        return
      }
      // la riga dell'errore è quella interna alla procedura: aprendola si va direttamente lì
      void handleOpenObject(o.kind, o.schema, o.name, 'alter', o.line, true)
    },
    [summary, handleOpenScript, handleOpenObject],
  )

  /**
   * ERRORE: doppio clic sul messaggio → il cursore va sulla riga indicata da SQL Server.
   *
   * Se l'errore arriva da una procedura, SQL Server conta le righe DENTRO la sua definizione
   * ("Procedura X, Riga 64"), mentre la tab dell'editor può contenere altro testo prima:
   * si cerca dove inizia la definizione e si somma lo scostamento (CREATE alla riga 101 →
   * "Riga 64" è la riga 164 della tab). Se la definizione è in un'altra tab aperta si passa
   * a quella; se non è aperta da nessuna parte si apre l'oggetto citato dal database.
   */
  const revealErrorLine = useCallback(
    (m: QueryMessage) => {
      const tab = editorTabs.find(t => t.id === activeEditorTab) ?? null
      const line = messageRevealLine(m, tab?.sql ?? '')
      console.log(
        `[errore] doppio clic: procedura=${m.procedure ?? '-'} riga=${m.line ?? '-'} → riga della tab ${line ?? '-'}`,
      )
      if (!line) return
      const nelTesto = !m.procedure || routineStartLine(tab?.sql ?? '', m.procedure) !== null
      if (editor && tab && nelTesto) {
        const max = editor.getModel()?.getLineCount() ?? line
        const target = Math.min(Math.max(1, line), max)
        editor.setPosition({ lineNumber: target, column: 1 })
        editor.revealLineInCenter(target)
        editor.focus()
        return
      }
      if (m.procedure) {
        const altra = editorTabs.find(
          t => t.id !== activeEditorTab && routineStartLine(t.sql, m.procedure ?? '') !== null,
        )
        if (altra) {
          pendingRevealRef.current = { tabId: altra.id, line }
          setActiveEditorTab(altra.id)
          return
        }
      }
      // non è aperta in nessuna tab: si apre l'oggetto citato (definizione dal database)
      const ref = errorObjectsFor(m, summary)[0]
      if (ref) openObjectFromError(ref)
    },
    [editor, editorTabs, activeEditorTab, summary, openObjectFromError],
  )

  /** Apre i file SQL trascinati (drag & drop) in nuove tab (nome = file, sovrascrittura via picker). */  const handleOpenFiles = useCallback(
    (files: { name: string; content: string }[]) => {
      for (const f of files) {
        newEditorTab(f.name.replace(/\.sql$/i, ''), f.content, connection?.database, true)
      }
    },
    [newEditorTab, connection],
  )

  /** Salva la tab attiva: sovrascrive l'originale se la tab ha l'handle, altrimenti apre il picker. */
  const saveActiveTab = useCallback(
    async (saveAs = false) => {
      if (!editor) return
      const tab = editorTabs.find(t => t.id === activeEditorTab)
      if (!tab) return
      const sql = editor.getValue()
      setBanner(null)
      const suggestedName = /\.sql$/i.test(tab.fileName ?? tab.title)
        ? (tab.fileName ?? tab.title)
        : `${tab.fileName ?? tab.title}.sql`
      // l'handle potrebbe essere stato perso dopo un reload (JSON): verifica che sia reale
      const handle =
        !saveAs && tab.fileHandle && typeof tab.fileHandle.createWritable === 'function'
          ? tab.fileHandle
          : null
      try {
        const savedHandle = await saveSqlFile(suggestedName, sql, handle)
        let newTitle: string | undefined
        if (savedHandle) {
          const file = await savedHandle.getFile()
          newTitle = file.name.replace(/\.sql$/i, '')
        }
        setEditorTabs(prev =>
          prev.map(t => {
            if (t.id !== activeEditorTab) return t
            return {
              ...t,
              sql,
              fileHandle: savedHandle ?? t.fileHandle,
              fromFile: savedHandle ? true : t.fromFile,
              fileName: newTitle ?? t.fileName,
              // titolo rinominato a mano: resta com'è al salvataggio
              title: newTitle && !saveAs && !t.titleCustom ? newTitle : t.title,
            }
          }),
        )
      } catch (e) {
        if (!(e instanceof DOMException && e.name === 'AbortError')) {
          setBanner(e instanceof Error ? e.message : String(e))
        }
      }
    },
    [editor, editorTabs, activeEditorTab],
  )

  /** Apre file .sql con il picker: la tab conserva l'handle per sovrascrivere l'originale. */
  const handleOpenFilePicker = useCallback(async () => {
    setBanner(null)
    try {
      const files = await openSqlFiles()
      for (const f of files) {
        const base = f.name.replace(/\.sql$/i, '')
        newEditorTab(base, f.content, connection?.database, true, f.handle, base)
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) {
        setBanner(e instanceof Error ? e.message : String(e))
      }
    }
  }, [newEditorTab, connection])

  if (!connection) {
    return (
      <FileDropZone onFiles={handleOpenFiles}>
        <LoginScreen onConnected={handleConnected} />
      </FileDropZone>
    )
  }

  const aiConfigured = aiStatus?.configured ?? false
  /**
   * RICHIESTA UTENTE: "nascondi anche la label che dice chiave deepseek non configurata".
   * Quando l'IA non è configurata non si mostra NESSuna etichetta: la barra resta pulita. Se invece la
   * chiave c'è, l'etichetta dice modello e stato (informazione utile). Lo stato "sconosciuto" (backend
   * che non risponde) resta invisibile: non serve a chi usa l'app.
   */
  const aiStatusText = aiStatus?.configured ? `DeepSeek ${aiStatus.model}` : ''
  const dbNames = summary?.databases.map(d => d.name) ?? []
  const dbOptions = dbNames.includes(connection.database) ? dbNames : [connection.database, ...dbNames]
  const activeTabInfo = editorTabs.find(t => t.id === activeEditorTab)
  const activeDbName = activeTabInfo?.database || connection.database
  const activeDbColor = dbTabColor(activeDbName, dbColors)
  // risultati/esecuzione/sottotab legati alla tab attiva
  const activeResult = activeEditorTab ? (tabResults[activeEditorTab] ?? null) : null
  const activeExecuting = activeEditorTab ? (tabExecuting[activeEditorTab] ?? false) : false
  const activeSql = activeEditorTab ? (tabSql[activeEditorTab] ?? '') : ''
  // GAMIFICATION: statistiche della tab attiva (dai dati salvati se non ancora in memoria)
  const activeStats: QueryStats | null = activeEditorTab
    ? (tabStats[activeEditorTab] ?? loadQueryStats(tabsInstance ?? '', activeEditorTab) ?? emptyQueryStats())
    : null
  const activeResultTab: Tab = activeEditorTab ? (tabResultTab[activeEditorTab] ?? 'results') : 'results'
  const setActiveResultTab = (t: Tab) => {
    if (!activeEditorTab) return
    setTabResultTab(prev => ({ ...prev, [activeEditorTab]: t }))
  }
  // vista "tutti i result set in sequenza" della tab attiva
  const activeSetsInSequenza = activeEditorTab ? (tabSetsInSequenza[activeEditorTab] ?? false) : false
  const setActiveSetsInSequenza = (v: boolean) => {
    if (!activeEditorTab) return
    setTabSetsInSequenza(prev => ({ ...prev, [activeEditorTab]: v }))
  }

  return (
    <FileDropZone onFiles={handleOpenFiles}>
      <div className="flex h-full flex-col">
        {pianoAperto && (
          <ExecutionPlanPanel
            piano={piano}
            inCorso={pianoInCorso}
            errore={pianoErrore}
            altriStatement={pianoAltri}
            onClose={() => setPianoAperto(false)}
            onApriScript={(titolo, sql) => {
              newEditorTab(titolo, sql, connection?.database, false, null)
              setPianoAperto(false)
            }}
          />
        )}
        <DragonBackground level={dragonLevel} visible={dragonShow} />
        <header className="flex shrink-0 items-center gap-3 border-b border-zinc-800 bg-zinc-900/70 px-4 py-2">
        <div className="flex items-center gap-2 font-semibold text-zinc-100">
          <DbIcon className="h-5 w-5 text-sky-400" />
          SQL Intelligence Assistant
        </div>
        <Badge tone="sky">
          {connection.server} · {connection.database}
        </Badge>
        {/* etichetta IA solo quando la chiave è configurata (richiesta utente) */}
        {aiConfigured && <Badge tone="emerald">{aiStatusText}</Badge>}
        {summary ? (
          <Badge tone="emerald">Schema: {summary.tables.length} tabelle</Badge>
        ) : (
          <Badge tone="rose">Schema non caricato</Badge>
        )}
        <button
          onClick={() => void reloadSummary()}
          disabled={summaryReloading}
          className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
          title="Aggiorna lo schema dal database (Ctrl+Shift+R) — rilegge tabelle, colonne, viste e routine"
        >
          <RefreshCw className={`h-4 w-4 text-emerald-300 ${summaryReloading ? 'animate-spin' : ''}`} /> Aggiorna schema
        </button>
        <button
          onClick={openSearchTab}
          className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          title={`Ricerca testuale nel database ${connection.database}: nomi, definizioni e (opzionale) dati — si apre in una tab`}
        >
          <Search className="h-4 w-4 text-sky-300" /> Cerca
        </button>
        <button
          onClick={() => setHelpOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          title="Apri la guida con tutte le funzioni"
        >
          <BookOpen className="h-4 w-4 text-amber-300" /> Aiuto
        </button>
        {activeStats && <QueryStatsBadge stats={activeStats} onClick={() => setStatsOpen(true)} />}
        <button
          onClick={() => void handleDisconnect()}
          className="ml-auto inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
        >
          <Unplug className="h-4 w-4 text-rose-300" /> Disconnetti
        </button>
      </header>

      {banner && (
        <div className="shrink-0 border-b border-rose-900 bg-rose-950/60 px-4 py-2 text-sm text-rose-200">{banner}</div>
      )}

      {/* NOTA (non è un errore): "era già aperta", "ricaricata dal database", "versione cambiata".
          Si chiude da sola dopo 8 secondi oppure con un clic. */}
      {nota && (
        <button
          onClick={() => setNota(null)}
          title="Chiudi l'avviso"
          className={`flex w-full shrink-0 items-center gap-2 border-b px-4 py-1.5 text-left text-sm transition-colors ${
            nota.tono === 'attenzione'
              ? 'border-amber-900 bg-amber-950/70 text-amber-100 hover:bg-amber-950'
              : 'border-sky-900 bg-sky-950/50 text-sky-100 hover:bg-sky-950/70'
          }`}
          data-nota={nota.tono}
        >
          <AlertTriangle className={`h-4 w-4 shrink-0 ${nota.tono === 'attenzione' ? 'text-amber-400' : 'text-sky-400'}`} />
          <span className="min-w-0 flex-1">{nota.testo}</span>
          <X className="h-3.5 w-3.5 shrink-0 opacity-60" />
        </button>
      )}

      {/* il contenitore è "relative": in modalità flottante la scheda si sovrappone a questo riquadro */}
      <div className="relative flex min-h-0 flex-1">
        {/* ------------------------------------------------------------------------------------
            SCHEDA DATABASE/OGGETTI: agganciata, flottante o nascosta (richiesta utente).
            - agganciata: colonna a sinistra, come sempre;
            - flottante: pannello sovrapposto all'editor (che prende tutta la larghezza), con ombra e
              angoli arrotondati;
            - nascosta: resta una linguetta sul bordo sinistro per riaprirla (o Ctrl+B).
            I tre pulsanti stanno in una striscia in cima al pannello.
            ------------------------------------------------------------------------------------ */}
        {layout.sidebarMode === 'nascosta' ? (
          <button
            onClick={() => setSidebarMode('agganciata')}
            className="flex w-6 shrink-0 flex-col items-center justify-start gap-1 border-r border-zinc-800 bg-zinc-900/60 pt-3 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-sky-300"
            title="Mostra la scheda con database e oggetti (Ctrl+B)"
            data-sidebar-lingetta=""
          >
            <PanelLeftOpen className="h-3.5 w-3.5" />
            <span className="mt-2 select-none text-[10px] [writing-mode:vertical-rl]">DATABASE</span>
          </button>
        ) : (
          <aside
            className={
              layout.sidebarMode === 'flottante'
                ? 'absolute bottom-2 left-2 top-2 z-40 flex shrink-0 flex-col overflow-hidden rounded-xl border border-zinc-600 bg-zinc-900 shadow-2xl shadow-black/70 ring-1 ring-black/40'
                : 'relative flex shrink-0 flex-col border-r border-zinc-800 bg-zinc-900/60'
            }
            style={{ width: layout.sidebarWidth }}
            data-sidebar={layout.sidebarMode}
          >
            {/* striscia comandi: aggancia / flottante / chiudi */}
            <div className="flex shrink-0 items-center gap-0.5 border-b border-zinc-800 bg-zinc-900/80 px-1 py-0.5">
              <button
                onClick={() => setSidebarMode('agganciata')}
                className={`rounded p-1 transition-colors hover:bg-zinc-800 ${layout.sidebarMode === 'agganciata' ? 'text-sky-300' : 'text-zinc-500 hover:text-sky-300'}`}
                title="Aggancia la scheda a sinistra (occupa spazio fisso, l'editor si restringe)"
                data-sidebar-modo="agganciata"
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => setSidebarMode('flottante')}
                className={`rounded p-1 transition-colors hover:bg-zinc-800 ${layout.sidebarMode === 'flottante' ? 'text-sky-300' : 'text-zinc-500 hover:text-sky-300'}`}
                title="Metti la scheda flottante: si sovrappone all'editor, che usa tutta la larghezza"
                data-sidebar-modo="flottante"
              >
                <AppWindow className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => setSidebarMode('nascosta')}
                className="ml-auto rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-rose-300"
                title="Chiudi del tutto la scheda (Ctrl+B per riaprirla)"
                data-sidebar-modo="nascosta"
              >
                <X className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => window.dispatchEvent(new Event('sql-intelli:ripristina-pannelli'))}
                className="rounded p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-sky-300"
                title="Ripristina i pannelli Database e Oggetti (entrambi aperti e ancorati a sinistra)"
                data-pannelli-ripristina=""
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            </div>

          <div className="min-h-0 flex-1">
            <Sidebar
              summary={summary}
              loading={loadingSummary && !summary}
              activeDatabase={connection.database}
              connectionId={connection.connectionId}
              onNuovaTab={(titolo, testo) => newEditorTab(titolo, testo, connection?.database, false, null)}
              onPreviewInEditor={handlePreviewInEditor}
              onOpenScript={handleOpenScript}
              onOpenReport={openReportTab}
              onOpenObject={(kind, schema, name, mode) =>
                void handleOpenObject(kind, schema, name, mode, undefined, false)
              }
              onShowCallGraph={(schema, name, kind) => openCallGraph(schema, name, kind, false)}
              onSwitchDatabase={handleSwitchDatabase}
              dbColors={dbColors}
              onSetDbColor={handleSetDbColor}
              rightDockEl={rightDockEl}
              onRightDockChange={handleRightDockChange}
            />
          </div>
            {/* MANIGLIA TONDA: si afferra col mouse molto meglio del bordo sottile */}
            <div
              onMouseDown={onSidebarResizeMouseDown}
              className="group absolute inset-y-0 -right-2 z-30 w-4 cursor-col-resize"
              title="Trascina (o afferra il pomello) per allargare/stringere la scheda"
              data-divisore="sidebar"
            >
              <ManigliaDivisore orientamento="verticale" />
            </div>
          </aside>
        )}

        <main className="flex min-w-0 flex-1 flex-col">
          {/* Barra delle tab dell'editor: a capo su 2 righe, poi elenco "»" */}
          <div className="flex items-center gap-1 border-b border-zinc-800 bg-zinc-900/60 px-1">
            <select
              /**
               * SEGNALAZIONE UTENTE: "cambiando tab con il db selezionato legato alla tab, una tab
               * aveva il db sbagliato". La combo mostrava il database della CONNESSIONE, che cambia
               * solo a switch finito: nel frattempo (o se lo switch falliva) restava il DB vecchio,
               * mentre la tab ne dichiarava un altro. Ora la fonte di verità è la TAB attiva: la combo
               * è sempre coerente con l'etichetta della tab, e il cambio vero si allinea dopo.
               */
              value={activeDbName}
              onChange={e => void handleSwitchDatabase(e.target.value)}
              className="mr-1 shrink-0 rounded border bg-zinc-900 px-1.5 py-1 text-xs font-semibold hover:border-sky-700 focus:outline-none"
              style={{ borderColor: activeDbColor, color: activeDbColor }}
              title={`Database attivo per questa tab: ${activeDbName} — seleziona per cambiare`}
              data-db-tab=""
            >
              {(dbOptions.includes(activeDbName) ? dbOptions : [activeDbName, ...dbOptions]).map(d => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
            <div
              ref={wrapRef}
              className="flex min-w-0 flex-1 flex-wrap items-center gap-1 overflow-hidden"
            >
            {editorTabs.map(t => (
              <div
                key={t.id}
                onContextMenu={e => {
                  e.preventDefault()
                  setTabMenu({
                    id: t.id,
                    x: Math.min(e.clientX, window.innerWidth - 230),
                    y: Math.min(e.clientY, window.innerHeight - 280),
                  })
                }}
                draggable
                onDragStart={e => {
                  e.dataTransfer.setData('text/tab-id', t.id)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onDragOver={e => {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                }}
                onDrop={e => {
                  e.preventDefault()
                  const fromId = e.dataTransfer.getData('text/tab-id')
                  if (fromId) moveTab(fromId, t.id)
                }}
                className={`group sql-tab relative flex h-7 shrink-0 cursor-grab items-center gap-1 border-t-2 border-r px-3 text-xs active:cursor-grabbing ${
                  t.id === activeEditorTab
                    ? 'border-x border-x-zinc-700 border-b-2 border-b-zinc-900 bg-zinc-700/90 font-semibold text-white shadow-[0_-2px_10px_rgba(56,189,248,0.12)]'
                    : 'border-r-zinc-800 text-zinc-500 hover:bg-zinc-800/40 hover:text-zinc-300'
                }`}
                style={{
                  borderTopColor: dbTabColor(t.database ?? connection.database, dbColors),
                  // gerarchia: le figlie rientrano sotto la loro principale
                  marginLeft: (livelliTab.get(t.id) ?? 0) * 12,
                }}
                title={`${t.title} · db: ${t.database || connection.database}${t.description ? ` — ${t.description}` : ''}${t.pinned ? ' (appuntata)' : ''}${
                  (livelliTab.get(t.id) ?? 0) > 0
                    ? ` — FIGLIA di “${editorTabs.find(p => p.id === t.parentId)?.title ?? '?'}” (livello ${livelliTab.get(t.id)} di ${MAX_TAB_DEPTH}; trascinala per staccarla)`
                    : ''
                }${t.id === activeEditorTab ? ' — SCHEDA ATTIVA — trascina per riordinare' : ''} — tasto destro: chiudi le altre / a destra / a sinistra / le non appuntate`}
              >
                {t.id === activeEditorTab && (
                  <span
                    className="absolute inset-x-0 -bottom-0.5 h-0.5"
                    style={{ backgroundColor: dbTabColor(t.database ?? connection.database, dbColors) }}
                  />
                )}
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: dbTabColor(t.database ?? connection.database, dbColors) }} />
                {(livelliTab.get(t.id) ?? 0) > 0 && (
                  <span
                    className="shrink-0 text-sky-500/80"
                    title={`Tab figlia — livello ${livelliTab.get(t.id)} di ${MAX_TAB_DEPTH}`}
                  >
                    <CornerDownRight className="h-3 w-3" />
                  </span>
                )}
                {t.icon && (
                  <span className="shrink-0 text-[13px] leading-none" title="Icona della tab">
                    {t.icon}
                  </span>
                )}
                <button
                  onClick={() => switchEditorTab(t.id)}
                  className={`max-w-40 truncate ${t.id === activeEditorTab ? 'font-bold' : 'font-medium'}`}
                  title={t.title}
                >
                  {t.title}
                </button>
                {/* La definizione sul database è cambiata dopo l'apertura: la tab lo mostra
                    anche quando non è quella attiva (richiesta utente: una cosa ad impatto). */}
                {t.objectRef?.stale && (
                  <span
                    className="shrink-0 text-amber-400"
                    data-versione-tab={t.id}
                    title={`${etichettaOggetto(t.objectRef.schema, t.objectRef.name)}: sul database la definizione è cambiata dopo l'apertura (versione di partenza vecchia)`}
                  >
                    <AlertTriangle className="h-3 w-3" />
                  </span>
                )}
                <button
                  onClick={() => {
                    setTitleDraft(t.title)
                    setDescDraft(t.description ?? '')
                    setIconDraft(t.icon ?? '')
                    setDescEditingTab(t.id)
                  }}
                  className={`rounded p-0.5 opacity-0 transition-opacity hover:bg-zinc-700 group-hover:opacity-100 ${
                    t.description ? '!opacity-100 text-amber-400' : 'text-zinc-400'
                  }`}
                  title={t.description ? `Titolo: ${t.title} — Descrizione: ${t.description} (modifica)` : 'Modifica titolo e descrizione della tab'}
                >
                  <StickyNote className="h-3 w-3" />
                </button>
                <button
                  onClick={() => togglePin(t.id)}
                  className={`rounded p-0.5 opacity-0 transition-opacity hover:bg-zinc-700 group-hover:opacity-100 ${
                    t.pinned ? '!opacity-100 text-amber-400' : 'text-zinc-400'
                  }`}
                  title={t.pinned ? 'Togli il pin' : 'Appunta la tab'}
                >
                  <Pin className="h-3 w-3" />
                </button>
                {!t.pinned && (
                  <button
                    onClick={() => closeEditorTab(t.id)}
                    className="rounded p-0.5 opacity-0 transition-opacity hover:bg-zinc-700 group-hover:opacity-100"
                    title="Chiudi tab"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))}
            {/* UN solo pulsante per la nuova tab: apre a DESTRA, subito dopo quella attiva.
                (Shift+clic o clic col tasto centrale la aprono a sinistra, come prima tab:
                è una scorciatoia, non un secondo pulsante.) */}
            <button
              onClick={e =>
                newEditorTab(
                  undefined,
                  DEFAULT_SQL,
                  undefined,
                  false,
                  null,
                  undefined,
                  e.shiftKey ? 'start' : 'end',
                )
              }
              onAuxClick={e => {
                if (e.button === 1) newEditorTab(undefined, DEFAULT_SQL, undefined, false, null, undefined, 'start')
              }}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded px-2 text-xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
              title="Nuova query in fondo (tutto a destra) — Shift+clic o clic col tasto centrale per aprirla come PRIMA tab"
            >
              <Plus className="h-3.5 w-3.5" />
              Nuova
            </button>
            </div>
            {tabOverflow && (
              <div className="relative shrink-0">
                <button
                  onClick={() => setOverflowOpen(v => !v)}
                  className={`inline-flex h-7 items-center rounded px-2 text-sm text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200 ${
                    overflowOpen ? 'bg-zinc-800 text-zinc-200' : ''
                  }`}
                  title={`${editorTabs.length} tab aperte: mostra l'elenco`}
                >
                  <span className="leading-none">»</span>
                </button>
                {overflowOpen && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setOverflowOpen(false)} />
                    <div className="absolute right-0 top-full z-50 mt-1 max-h-80 w-72 overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 py-1 shadow-2xl">
                      <div className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
                        {editorTabs.length} tab aperte
                      </div>
                      {editorTabs.map(t => (
                        <button
                          key={t.id}
                          onClick={() => {
                            switchEditorTab(t.id)
                            setOverflowOpen(false)
                          }}
                          className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-zinc-800 ${
                            t.id === activeEditorTab ? 'bg-zinc-800/70 text-white' : 'text-zinc-300'
                          }`}
                          title={t.title}
                        >
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: dbTabColor(t.database ?? connection.database, dbColors) }}
                          />
                          <span className="min-w-0 flex-1 truncate">
                            {t.icon ? `${t.icon} ` : ''}
                            {t.title}
                          </span>
                          {t.pinned && <Pin className="h-3 w-3 shrink-0 text-amber-400" />}
                          {t.id === activeEditorTab && <span className="shrink-0 text-sky-400">●</span>}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {/* descrizione della tab attiva (nota libera) */}
          {activeTabInfo?.description && (
            <div className="flex items-center gap-1.5 border-b border-zinc-800 bg-zinc-900/30 px-3 py-1 text-xs italic text-zinc-400">
              <StickyNote className="h-3 w-3 shrink-0 text-amber-400" />
              <span className="truncate" title={activeTabInfo.description}>
                {activeTabInfo.description}
              </span>
            </div>
          )}

          <div
            ref={editorPaneRef}
            className="shrink-0"
            style={{
              flexGrow: risultatiVisibili ? editorPct : 1,
              flexBasis: 0,
              border: `2px solid ${activeDbColor}`,
              minHeight: 0,
            }}
            title={`Query su database: ${activeDbName} — trascina il divisore sotto per ridimensionare`}
          >
            {/* AVVISO "VERSIONE VECCHIA": la tab attiva modifica un oggetto la cui definizione sul
                database è cambiata dopo l'apertura. Ben visibile, con le due azioni possibili. */}
            {tabAttiva?.objectRef?.stale && activeEditorTab && (
              <div
                className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-800 bg-amber-950/80 px-3 py-1.5 text-xs text-amber-100"
                data-versione="vecchia"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span className="min-w-0 flex-1">
                  <b className="text-amber-300">Stai lavorando da una versione vecchia</b> di{' '}
                  <span className="font-mono">{etichettaOggetto(tabAttiva.objectRef.schema, tabAttiva.objectRef.name)}</span>:
                  sul database la definizione è cambiata dopo l'apertura di questa tab (
                  {quandoAperta(tabAttiva.objectRef.openedAt)}).
                </span>
                <button
                  onClick={() => void ricaricaOggettoNellaTab()}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-700 px-2 py-0.5 font-medium transition-colors hover:bg-amber-900/60"
                  title="Sostituisce il testo della tab con la definizione del database (chiede conferma se la tab è stata modificata)"
                >
                  <RefreshCw className="h-3 w-3" /> Ricarica dal database
                </button>
                <button
                  onClick={ignoraVersioneVecchia}
                  className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-amber-200/80 transition-colors hover:bg-amber-900/40 hover:text-amber-100"
                  title="Continua con la versione di partenza (l'avviso sparisce per questa tab)"
                >
                  <X className="h-3 w-3" /> Ignora
                </button>
              </div>
            )}
            {/* La ricerca e i diagrammi vivono in TAB: il pannello resta MONTATO (nascosto quando
                non è la tab attiva) così i risultati non si perdono passando da una tab all'altra.
                L'editor Monaco resta montato per la stessa ragione, ma va NASCOSTO quando la tab
                attiva è un pannello: altrimenti occupa l'area e spinge il pannello fuori vista. */}
            <div className={`h-full min-h-0 ${pannelloAlPostoDiMonaco ? 'hidden' : ''}`}>
              {activeEditorTab ? (
              <SqlEditor
                connectionId={connection.connectionId}
                summary={summary}
                executing={activeExecuting}
                aiEnabled={aiEnabled}
                onAiEnabledChange={setAiEnabled}
                aiConfigured={aiConfigured}
                aiStatusText={aiStatusText}
                dragonLevel={dragonLevel}
                fireTick={fireTick}
                onExecute={(sql: string) => void handleExecute(sql)}
                onAnteprimaModifiche={anteprimaModifiche}
                onPiano={() => void mostraPiano()}
                onContentChange={handleContentChange}
                onSave={() => saveActiveTab(false)}
                onSaveAs={() => saveActiveTab(true)}
                onOpenFile={handleOpenFilePicker}
                fontSize={settings.fontSize}
                theme={settings.theme}
                formatter={settings.formatter}
                onFormatterChange={setFormatter}
                virgolaACapo={settings.virgolaACapo}
                onVirgolaACapoChange={setVirgolaACapo}
                sqlFluff={settings.sqlFluff}
                onSqlFluffChange={setSqlFluffOptions}
                onZoomFont={zoomFont}
                onToggleTheme={toggleTheme}
                registerEditor={setEditor}
                onOpenObject={(kind, schema, name, mode) =>
                  void handleOpenObject(kind, schema, name, mode, undefined, true)
                }
                onShowCallGraph={(kind, schema, name) => openCallGraph(schema, name, kind)}
              />
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-zinc-600">
                  <FilePlus2 className="h-8 w-8 text-zinc-700" />
                  <p>Nessuna query aperta.</p>
                  <button
                    onClick={() => newEditorTab()}
                    className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-sky-500"
                  >
                    <FilePlus2 className="h-4 w-4" /> Nuova query
                  </button>
                  <p className="text-xs text-zinc-700">…oppure trascina un file .sql qui</p>
                </div>
              )}
            </div>

            {/* SCHEDE XML: ogni valore XML aperto dal menu della cella ha la sua tab, con il testo
                indentato, i nodi colorati e la ricerca (richiesta utente) */}
            {editorTabs
              .filter(t => t.kind === 'xml' && t.xml)
              .map(t => (
                <div key={t.id} className={`h-full min-h-0 ${t.id === activeEditorTab ? '' : 'hidden'}`}>
                  <XmlViewerTab
                    colonna={t.xml!.colonna}
                    valore={t.xml!.valore}
                    onClose={() => {
                      setEditorTabs(prev => prev.filter(x => x.id !== t.id))
                    }}
                  />
                </div>
              ))}

            {/* RICERCA GENERALE (stile Redgate SQL Search): risultati sopra, anteprima sotto */}
            {searchTabIndex(editorTabs) >= 0 && connection && (
              <div className={`h-full min-h-0 ${activeTabIsSearch ? '' : 'hidden'}`}>
                <SearchPanel
                  connectionId={connection.connectionId}
                  database={connection.database}
                  summary={summary}
                  onOpenObject={(kind, schema, name, mode) =>
                    void handleOpenObject(kind, schema, name, mode, undefined, true)
                  }
                  onShowCallGraph={(schema, name, kind) => openCallGraph(schema, name, kind)}
                />
              </div>
            )}

            {/* REPORT UTILIZZO TABELLE: vive in una tab (non in una finestra), con elenco,
                istogramma delle più pesanti e script di svuotamento in una nuova tab */}
            {reportTabIndex(editorTabs) >= 0 && connection && (
              <div className={`h-full min-h-0 ${activeTabIsReport ? '' : 'hidden'}`}>
                <TableReportPanel
                  connectionId={connection.connectionId}
                  database={connection.database}
                  onOpenScript={(title, sql) => handleOpenScript(title, sql, true)}
                />
              </div>
            )}

            {/* DIAGRAMMI delle chiamate: una tab per routine, tutte MONTATE (nascoste se non
                attive) così non si perde il centro/direzione passando da una tab all'altra */}
            {editorTabs
              .filter(t => t.kind === 'graph' && t.routine)
              .map(t => (
                <div key={t.id} className={`h-full min-h-0 ${t.id === activeEditorTab ? '' : 'hidden'}`}>
                  <CallGraphPanel
                    target={t.routine!}
                    graph={callGraph}
                    loading={callGraphLoading}
                    error={callGraphError}
                    onReload={() => void loadCallGraph(true)}
                    onOpenObject={(kind, schema, name) =>
                      void handleOpenObject(kind, schema, name, 'alter', undefined, true)
                    }
                  />
                </div>
              ))}
          </div>

          {risultatiVisibili && (
            <div
              onMouseDown={startSplitDrag}
              className="group relative z-10 flex h-3 shrink-0 cursor-row-resize items-center justify-center border-y border-zinc-800 bg-zinc-900/80 hover:bg-sky-950/60"
              title="Trascina (o afferra il pomello) per ridimensionare editor e risultati"
              data-divisore="risultati"
            >
              <ManigliaDivisore orientamento="orizzontale" />
            </div>
          )}

          {risultatiVisibili && (
            <div
              ref={resultsPaneRef}
              className="flex min-h-0 flex-col"
              style={{ flexGrow: 100 - editorPct, flexBasis: 0 }}
              data-risultati="pannello"
            >
              <div className="flex shrink-0 items-center gap-1 border-b border-zinc-800 bg-zinc-900/40 px-2">
                <TabButton
                  active={activeResultTab === 'results'}
                  onClick={() => setActiveResultTab('results')}
                  icon={<Table2 className="h-4 w-4" />}
                  label="Risultati"
                  count={activeResult?.resultSets.length}
                />
                <TabButton
                  active={activeResultTab === 'print'}
                  onClick={() => setActiveResultTab('print')}
                  icon={<TerminalSquare className="h-4 w-4" />}
                  label="Messaggi / PRINT"
                  count={activeResult?.messages.length}
                  error={hasErrorMessage(activeResult?.errors)}
                />
                {activeResult && !activeExecuting && (
                  <span
                    className="ml-auto flex items-center gap-1 text-[11px] text-zinc-500"
                    title="Tempo impiegato da SQL Server per eseguire la query"
                    data-durata-query=""
                  >
                    <Clock className="h-3 w-3" />
                    Eseguita in <span className="tabular-nums text-zinc-300">{formatDurata(activeResult.elapsedMs)}</span>
                  </span>
                )}
              </div>
              <div className="min-h-0 flex-1">
                {activeResultTab === 'results' ? (
                  <ResultsPanel
                    result={activeResult}
                    executing={activeExecuting}
                    sourceSql={activeSql}
                    summary={summary}
                    onOpenObject={openObjectFromError}
                    onJumpToLine={revealErrorLine}
                    continuous={activeSetsInSequenza}
                    onContinuousChange={setActiveSetsInSequenza}
                    onOpenXml={openXmlTab}
                  />
                ) : (
                  <PrintPanel
                    result={activeResult}
                    executing={activeExecuting}
                    summary={summary}
                    onOpenObject={openObjectFromError}
                    onJumpToLine={revealErrorLine}
                  />
                )}
              </div>
            </div>
          )}
        </main>

        {/* Colonna destra: ospita il pannello agganciato a destra (contenuto portato dalla Sidebar) */}
        {layout.rightDock && (
          <aside
            ref={rightDockRefCb}
            className="relative flex h-full shrink-0 flex-col border-l border-zinc-800 bg-zinc-900/60"
            style={{ width: layout.rightDock.width }}
          >
            {/* MANIGLIA TONDA anche sul divisore della colonna destra (stesso pomello della sidebar) */}
            <div
              onMouseDown={onRightResizeMouseDown}
              className="group absolute inset-y-0 -left-2 z-30 w-4 cursor-col-resize"
              title="Trascina (o afferra il pomello) per allargare/stringere la colonna"
              data-divisore="destra"
            >
              <ManigliaDivisore orientamento="verticale" />
            </div>
          </aside>
        )}
      </div>
      </div>
      {helpOpen && <HelpPage onClose={() => setHelpOpen(false)} />}
      {statsOpen && activeStats && <QueryStatsModal stats={activeStats} onClose={() => setStatsOpen(false)} />}

      {/* Popover: titolo e descrizione libera della tab */}
      {descEditingTab && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setDescEditingTab(null)}
        >
          <div
            className="w-[min(480px,92vw)] rounded-lg border border-zinc-700 bg-zinc-900 p-4 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-zinc-100">
              <StickyNote className="h-4 w-4 text-amber-400" /> Titolo, icona e descrizione della tab
            </h3>
            <label className="mb-1 block text-xs font-medium text-zinc-400">
              Icona / simbolo / emoji (facoltativa)
            </label>
            <div className="flex items-center gap-2">
              <input
                value={iconDraft}
                onChange={e => setIconDraft(e.target.value)}
                placeholder="es. ⭐  ✅  🐞  ⚠️  (anche un simbolo come ★  ◆  →)"
                maxLength={8}
                className="w-24 rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-center text-lg text-zinc-100 placeholder:text-xs placeholder:text-zinc-600 focus:border-sky-500 focus:outline-none"
              />
              <div className="flex flex-1 flex-wrap gap-1">
                {TAB_ICON_PRESETS.map(ic => (
                  <button
                    key={ic}
                    onClick={() => setIconDraft(ic)}
                    title={`Usa ${ic}`}
                    className={`rounded px-1.5 py-0.5 text-base transition-colors hover:bg-zinc-700 ${
                      iconDraft === ic ? 'bg-zinc-700 ring-1 ring-sky-500' : 'bg-zinc-800/60'
                    }`}
                  >
                    {ic}
                  </button>
                ))}
                <button
                  onClick={() => setIconDraft('')}
                  title="Nessuna icona"
                  className="rounded bg-zinc-800/60 px-1.5 py-0.5 text-[11px] text-zinc-400 transition-colors hover:bg-zinc-700 hover:text-zinc-200"
                >
                  nessuna
                </button>
              </div>
            </div>
            <label className="mb-1 mt-3 block text-xs font-medium text-zinc-400">Titolo</label>
            <input
              autoFocus
              value={titleDraft}
              onChange={e => setTitleDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  saveTabDescription()
                }
                if (e.key === 'Escape') setDescEditingTab(null)
              }}
              placeholder="Nome della tab (es. 'Report clienti Q3')"
              className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500 focus:outline-none"
            />
            <label className="mb-1 mt-3 block text-xs font-medium text-zinc-400">Descrizione (nota libera)</label>
            <textarea
              value={descDraft}
              onChange={e => setDescDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  saveTabDescription()
                }
                if (e.key === 'Escape') setDescEditingTab(null)
              }}
              placeholder="Scrivi una nota libera per questa tab (es. 'Report mensile clienti', 'Da controllare', …)"
              rows={3}
              className="w-full rounded-md border border-zinc-700 bg-zinc-950 p-2.5 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500 focus:outline-none"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setDescEditingTab(null)}>
                Annulla
              </Button>
              <Button size="sm" onClick={saveTabDescription}>
                Salva
              </Button>
            </div>
          </div>
        </div>
      )}
      {/* Chiusura di una tab con figlie aperte: si chiede se chiudere anche loro (tasto destro
          o "×" passano da qui) */}
      {closeConfirm &&
        (() => {
          const padre = editorTabs.find(t => t.id === closeConfirm.id)
          const n = closeConfirm.childIds.length
          return (
            <div
              className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
              onClick={() => setCloseConfirm(null)}
            >
              <div
                className="w-full max-w-md rounded-lg border border-zinc-700 bg-zinc-900 p-4 shadow-2xl"
                onClick={e => e.stopPropagation()}
              >
                <div className="mb-1 flex items-center gap-2 text-sm font-semibold text-zinc-100">
                  <CornerDownRight className="h-4 w-4 text-sky-400" />
                  Chiudere anche le tab figlie?
                </div>
                <p className="mb-4 text-xs text-zinc-400">
                  “{padre?.title ?? 'La tab'}” ha {n === 1 ? '1 tab figlia aperta' : `${n} tab figlie aperte`} (la
                  gerarchia arriva a {MAX_TAB_DEPTH} livelli). Se chiudi solo questa, le figlie tornano in prima linea.
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    className="rounded border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                    onClick={() => setCloseConfirm(null)}
                  >
                    Annulla
                  </button>
                  <button
                    className="rounded border border-zinc-700 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                    onClick={() => {
                      const p = closeConfirm
                      setCloseConfirm(null)
                      removeTabs(closeTabIds(editorTabs, p.id, false))
                    }}
                  >
                    Chiudi solo questa
                  </button>
                  <button
                    className="rounded bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
                    onClick={() => {
                      const p = closeConfirm
                      setCloseConfirm(null)
                      removeTabs(closeTabIds(editorTabs, p.id, true))
                    }}
                  >
                    {n === 1 ? 'Chiudi anche la figlia' : `Chiudi anche le ${n} figlie`}
                  </button>
                </div>
              </div>
            </div>
          )
        })()}
      {/* SWITCHER delle tab (Alt+PagGiù / Alt+PagSu): elenco in ordine di ultimo uso */}
      {switcher && (
        <div className="pointer-events-none fixed inset-0 z-[200] flex items-center justify-center">
          <div className="min-w-[420px] max-w-[640px] rounded-lg border border-zinc-600 bg-zinc-900/95 p-3 shadow-2xl ring-1 ring-black/40">
            <div className="mb-2 flex items-center justify-between px-1 text-[11px] uppercase tracking-wide text-zinc-500">
              <span>Schede · ordine di ultimo uso</span>
              <span>Alt+PagGiù / Alt+PagSu · rilascia Alt per aprire</span>
            </div>
            <div className="flex flex-col gap-0.5">
              {switcher.ids.map((id, i) => {
                const tab = editorTabs.find(x => x.id === id)
                if (!tab) return null
                return (
                  <div
                    key={id}
                    className={`flex items-center gap-2 rounded px-2 py-1.5 text-xs ${
                      i === switcher.sel ? 'bg-sky-600/30 text-white ring-1 ring-sky-500/60' : 'text-zinc-300'
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: dbTabColor(tab.database ?? connection.database, dbColors) }}
                    />
                    <span className="flex-1 truncate">{tab.title}</span>
                    <span className="shrink-0 text-[10px] text-zinc-500">{tab.database ?? connection.database}</span>
                    {i === 0 && <span className="shrink-0 text-[10px] text-sky-400">attiva</span>}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}
      {/* Menu contestuale della tab (tasto destro): chiusure multiple in stile SSMS */}
      {tabMenu &&
        (() => {
          const anchor = editorTabs.find(t => t.id === tabMenu.id)
          const pinned = !!anchor?.pinned
          const n = (mode: TabCloseMode) => countClosableTabs(editorTabs, tabMenu.id, mode)
          const run = (mode: TabCloseMode) => applyTabClosePlan(tabMenu.id, mode)
          const itemCls =
            'flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-200 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:text-zinc-600'
          const item = (label: string, count: number, mode: TabCloseMode) => (
            <button className={itemCls} disabled={count === 0} onClick={() => run(mode)}>
              <span className="flex-1">{label}</span>
              <span className="tabular-nums text-zinc-500">{count}</span>
            </button>
          )
          return (
            <>
              <div
                className="fixed inset-0 z-50"
                onClick={() => setTabMenu(null)}
                onContextMenu={e => {
                  e.preventDefault()
                  setTabMenu(null)
                }}
              />
              <div
                className="fixed z-50 min-w-56 rounded-md border border-zinc-700 bg-zinc-900 py-1 shadow-2xl"
                style={{ left: tabMenu.x, top: tabMenu.y }}
              >
                <div className="flex items-center gap-2 border-b border-zinc-800 px-3 pb-1.5 pt-1">
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: dbTabColor(anchor?.database ?? connection.database, dbColors) }}
                  />
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold text-zinc-100">
                    {anchor?.title ?? 'Tab'}
                  </span>
                  {pinned && (
                    <span className="flex items-center gap-1 text-[10px] text-amber-400">
                      <Pin className="h-3 w-3" /> appuntata
                    </span>
                  )}
                </div>
                <button
                  className={itemCls}
                  disabled={pinned}
                  onClick={() => {
                    const id = tabMenu.id
                    setTabMenu(null)
                    closeEditorTab(id)
                  }}
                  title={pinned ? 'Le tab appuntate non si chiudono: togli prima il pin' : undefined}
                >
                  Chiudi
                </button>
                <button
                  className={itemCls}
                  onClick={() => {
                    const tab = editorTabs.find(t => t.id === tabMenu.id)
                    if (!tab) {
                      setTabMenu(null)
                      return
                    }
                    setTitleDraft(tab.title)
                    setDescDraft(tab.description ?? '')
                    setIconDraft(tab.icon ?? '')
                    setDescEditingTab(tab.id)
                    setTabMenu(null)
                  }}
                >
                  Icona / titolo / descrizione…
                </button>
                <div className="my-1 h-px bg-zinc-800" />
                {item('Chiudi tutte le altre', n('others'), 'others')}
                {item('Chiudi quelle a destra', n('right'), 'right')}
                {item('Chiudi quelle a sinistra', n('left'), 'left')}
                <div className="my-1 h-px bg-zinc-800" />
                {item('Chiudi le non appuntate', n('unpinned'), 'unpinned')}
              </div>
            </>
          )
        })()}
    </FileDropZone>
  )
}

function TabButton({
  active,
  onClick,
  icon,
  label,
  count,
  error,
}: {
  active: boolean
  onClick: () => void
  icon: ReactNode
  label: string
  count?: number
  /** Evidenzia in rosso il contatore (es. errori nei messaggi). */
  error?: boolean
}) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors ${
        active
          ? 'border-sky-500 text-zinc-100'
          : error
            ? 'border-transparent text-rose-400 hover:border-rose-800'
            : 'border-transparent text-zinc-500 hover:border-zinc-700 hover:text-zinc-300'
      }`}
    >
      {icon}
      {label}
      {count !== undefined && count > 0 && (
        <span
          className={`rounded-full px-1.5 text-[10px] ${
            error ? 'bg-rose-900/70 text-rose-200' : 'bg-zinc-800 text-zinc-400'
          }`}
        >
          {count}
        </span>
      )}
    </button>
  )
}
