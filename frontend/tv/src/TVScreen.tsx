import { useEffect, useRef, useState } from 'react'

import { api, notifyTVClosed } from '@/api'
import type { QueueItem, TVSnapshot } from '@/types'

/** Estados del reproductor de YouTube (IFrame Player API). */
const PLAYER_UNSTARTED = -1
const PLAYER_ENDED = 0
const PLAYER_PLAYING = 1

/** Si el video no avanza en este tiempo, se asume trabado/error y se salta. */
const START_STALL_MS = 15000
/** Cada cuánto revisa el estado el watchdog. */
const HEARTBEAT_MS = 3000
/** Tiempo para confirmar que el autoplay con sonido funcionó. */
const SOUND_FALLBACK_MS = 4000

const YT_API_SRC = 'https://www.youtube.com/iframe_api'

/** Tipos mínimos de la API oficial (evita depender de @types/youtube). */
type YTPlayer = {
  playVideo: () => void
  pauseVideo: () => void
  stopVideo: () => void
  mute: () => void
  unMute: () => void
  getPlayerState: () => number
  getCurrentTime: () => number
  getDuration: () => number
  loadVideoById: (
    videoId: string | { videoId: string; startSeconds?: number },
  ) => void
  destroy: () => void
}

type YTEvent = { target: YTPlayer; data: number }

type YTPlayerOptions = {
  width?: string
  height?: string
  videoId?: string
  playerVars?: Record<string, number | string>
  events?: {
    onReady?: (event: { target: YTPlayer }) => void
    onStateChange?: (event: YTEvent) => void
    onError?: (event: YTEvent) => void
  }
}

type YTNamespace = {
  Player: new (element: HTMLElement, options: YTPlayerOptions) => YTPlayer
}

declare global {
  interface Window {
    YT?: YTNamespace
    onYouTubeIframeAPIReady?: () => void
  }
}

let ytApiPromise: Promise<YTNamespace> | null = null

/** Carga la API oficial de YouTube una sola vez por página. */
function loadYouTubeApi(): Promise<YTNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT)
  if (ytApiPromise) return ytApiPromise

  ytApiPromise = new Promise((resolve) => {
    const previous = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      previous?.()
      if (window.YT?.Player) resolve(window.YT)
    }
    const script = document.createElement('script')
    script.src = YT_API_SRC
    document.head.appendChild(script)
  })
  return ytApiPromise
}

/**
 * Vista TV: reproduce la cola de YouTube en pantalla completa.
 *
 * Usa la API oficial IFrame (no el iframe con postMessage crudo), que entrega
 * de forma confiable el estado real (reproduciendo/fin), los errores de
 * embedding y el tiempo actual. Así:
 * - los errores ("Ver en YouTube", no embebible, eliminado) se saltan solos;
 * - las canciones NO se cortan por duración estimada: se espera al fin real;
 * - un watchdog salta solo si el video se queda trabado (sin avanzar).
 *
 * También puede correr embebida dentro del panel del dueño (``?panel=1``) para
 * que el panel reproduzca y avance cuando el bar no tiene TV física.
 */
export function TVScreen() {
  const [snapshot, setSnapshot] = useState<TVSnapshot | null>(null)
  const [currentId, setCurrentId] = useState<number | null>(null)
  const [messageIndex, setMessageIndex] = useState(0)
  // Empieza en silencio en la UI; el reproductor intenta sonar y, si el
  // navegador lo permite, el chequeo de sonido actualiza a "sonido activado".
  const [muted, setMuted] = useState<boolean>(true)
  const [playerReady, setPlayerReady] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)

  // Slug del bar: /tv/<slug>
  const slug = window.location.pathname.split('/')[2] ?? ''

  // Modo embebido: la TV se carga dentro del panel del dueño (iframe).
  const params = new URLSearchParams(window.location.search)
  const embedded = window.self !== window.top || params.get('panel') === '1'
  const mini = params.get('mini') === '1'

  const currentIdRef = useRef<number | null>(null)
  const queueRef = useRef<QueueItem[]>([])
  const advancingRef = useRef(false)
  const autodjRef = useRef(false)
  const autodjRetryRef = useRef(false)
  const autodjRetryCountRef = useRef(0)
  const blockedRef = useRef(false)
  const mutedRef = useRef(muted)

  // Reproductor oficial de YouTube.
  const playerContainerRef = useRef<HTMLDivElement | null>(null)
  const playerRef = useRef<YTPlayer | null>(null)
  const playerReadyRef = useRef(false)
  const creatingPlayerRef = useRef(false)
  const pendingVideoIdRef = useRef<string | null>(null)
  const pendingStartRef = useRef<number>(0)

  // ¿El usuario ya interactuó (tocó "Activar sonido") en esta carga de página?
  const activatedRef = useRef(false)
  const soundCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Timers del watchdog.
  const playerStateRef = useRef<number>(PLAYER_UNSTARTED)
  const loadAtRef = useRef<number>(Date.now())
  const lastPlayingAtRef = useRef<number>(0)
  const lastCurrentTimeRef = useRef<number>(-1)
  const lastErroredRef = useRef<{ id: number; at: number } | null>(null)

  // ID de esta pestaña de TV: evita que el cierre de una TV vieja borre la
  // presencia de una TV nueva.
  const sessionIdRef = useRef<string>(
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )

  const current =
    snapshot?.queue.find((item) => item.id === currentId) ?? snapshot?.playing ?? null
  const upcoming = snapshot?.queue.filter((item) => item.id !== currentId) ?? []
  const blocked = Boolean(snapshot?.access?.blocked)
  const videoId = current?.playlist_item.youtube_id ?? null
  const videoIdRef = useRef<string | null>(null)
  videoIdRef.current = videoId

  // Reanuda en el segundo en que va la canción (importante al pasar de la TV
  // al mini reproductor del panel o al recargar la página).
  const startedAtMs = current?.started_at ? Date.parse(current.started_at) : Number.NaN
  const elapsedSeconds = Number.isFinite(startedAtMs)
    ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
    : 0
  // Solo reanuda si la canción llevaba varios segundos sonando (recarga o
  // traspaso TV→panel). Para una canción nueva arranca desde el inicio.
  const startSeconds = elapsedSeconds > 5 ? elapsedSeconds : 0
  const startSecondsRef = useRef(0)
  startSecondsRef.current = startSeconds

  useEffect(() => {
    queueRef.current = snapshot?.queue ?? []
  }, [snapshot])

  useEffect(() => {
    mutedRef.current = muted
  }, [muted])

  /** Mantiene el estado del botón sincronizado con el Fullscreen API. */
  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  /**
   * Si al intentar sonar el navegador bloquea el autoplay (el video se pausa),
   * vuelve a silencio para que la música NUNCA se detenga.
   */
  const armSoundFallback = () => {
    if (soundCheckRef.current) clearTimeout(soundCheckRef.current)
    soundCheckRef.current = setTimeout(() => {
      const player = playerRef.current
      if (!player) return
      if (player.getPlayerState() !== PLAYER_PLAYING) {
        player.mute()
        player.playVideo()
        setMuted(true)
      } else {
        setMuted(false)
      }
    }, SOUND_FALLBACK_MS)
  }

  /** Activa el sonido (siempre dentro de un gesto del usuario). */
  const activateSound = () => {
    const player = playerRef.current
    activatedRef.current = true
    if (!player) return
    player.unMute()
    player.playVideo()
    setMuted(false)
    armSoundFallback()
  }

  /** Activa o silencia el sonido. */
  const toggleMute = () => {
    const player = playerRef.current
    if (!player) return
    if (mutedRef.current) {
      activateSound()
    } else {
      player.mute()
      setMuted(true)
    }
  }

  /** Entra/sale de pantalla completa (modo kiosco). */
  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen()
    } else {
      void document.documentElement.requestFullscreen()
    }
  }

  // Cualquier primer clic/tap/tecla en la página activa el sonido (el navegador
  // exige un gesto una vez). Así no hay que buscar el botón.
  useEffect(() => {
    const activate = () => {
      if (activatedRef.current) return
      activateSound()
    }
    window.addEventListener('pointerdown', activate, { once: true })
    window.addEventListener('keydown', activate, { once: true })
    return () => {
      window.removeEventListener('pointerdown', activate)
      window.removeEventListener('keydown', activate)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Marca el inicio de la canción actual para el watchdog. */
  const markStart = (_item?: QueueItem) => {
    autodjRetryCountRef.current = 0
    loadAtRef.current = Date.now()
    lastPlayingAtRef.current = 0
    lastCurrentTimeRef.current = -1
    playerStateRef.current = PLAYER_UNSTARTED
    lastErroredRef.current = null
  }

  /** Pide al AutoDJ una canción del género del bar cuando la cola queda vacía. */
  const triggerAutoDJ = () => {
    // Bar suspendido por pago: no tiene sentido pedir canciones (402).
    if (blockedRef.current) return
    if (autodjRef.current) {
      // Ya hay una búsqueda en curso: pide reintentar al terminar.
      autodjRetryRef.current = true
      return
    }
    autodjRef.current = true
    const retryRequested = autodjRetryRef.current
    autodjRetryRef.current = false

    void api<TVSnapshot>(`/client/${slug}/autodj/`, { method: 'POST' })
      .then((generated) => {
        autodjRef.current = false
        setSnapshot(generated)
        if (generated.playing) {
          autodjRetryCountRef.current = 0
          currentIdRef.current = generated.playing.id
          setCurrentId(generated.playing.id)
          markStart(generated.playing)
          return
        }

        // Sin canción y sin cola: reintenta unas veces (YouTube puede estar
        // limitado o el circuito abierto) para no quedarse en "Cola vacía".
        const queue = generated.queue ?? []
        if (queue.length === 0 && (retryRequested || autodjRetryCountRef.current < 4)) {
          autodjRetryCountRef.current += 1
          setTimeout(() => {
            if (currentIdRef.current === null) triggerAutoDJRef.current()
          }, 2500)
        }
      })
      .catch(() => {
        autodjRef.current = false
        if (autodjRetryCountRef.current < 4) {
          autodjRetryCountRef.current += 1
          setTimeout(() => {
            if (currentIdRef.current === null) triggerAutoDJRef.current()
          }, 3000)
        }
      })
  }

  /**
   * Avanza a la siguiente canción de la cola (con guarda anti-doble).
   *
   * Si el ítem actual ya no está en la cola (otra pestaña avanzó o el backend
   * lo marcó), retoma la primera canción aprobada en espera.
   */
  const advance = () => {
    if (advancingRef.current) return
    advancingRef.current = true
    setTimeout(() => {
      advancingRef.current = false
    }, 1500)

    const queue = queueRef.current
    const idx = queue.findIndex((item) => item.id === currentIdRef.current)
    const next =
      (idx >= 0 ? queue[idx + 1] : undefined) ??
      queue.find((item) => item.id !== currentIdRef.current && item.status === 'approved')

    if (next) {
      currentIdRef.current = next.id
      setCurrentId(next.id)
      void api(`/client/${slug}/playing/${next.id}/`, { method: 'POST' }).catch(() => {})
      markStart(next)
    } else {
      // Fin de la cola: marca la canción como reproducida y deja que el AutoDJ
      // continúe con el género del bar.
      const endedId = currentIdRef.current
      if (endedId) {
        void api(`/client/${slug}/played/${endedId}/`, { method: 'POST' }).catch(() => {})
      }
      currentIdRef.current = null
      setCurrentId(null)
      triggerAutoDJ()
    }
  }

  const advanceRef = useRef(advance)
  advanceRef.current = advance

  const triggerAutoDJRef = useRef(triggerAutoDJ)
  triggerAutoDJRef.current = triggerAutoDJ

  /**
   * Salta la canción actual cuando YouTube no la puede reproducir.
   *
   * Reporta el video roto al backend (lo marca como reproducido y lo excluye
   * unos días) y luego intenta la siguiente de la cola; si no hay, AutoDJ.
   */
  const skipErrored = (errorCode?: number) => {
    const erroredId = currentIdRef.current
    if (erroredId === null) return

    const last = lastErroredRef.current
    if (last && last.id === erroredId && Date.now() - last.at < 1500) return
    lastErroredRef.current = { id: erroredId, at: Date.now() }

    const codeQuery = errorCode ? `?code=${errorCode}` : ''
    void api(`/client/${slug}/error/${erroredId}/${codeQuery}`, { method: 'POST' }).catch(
      () => {},
    )

    advancingRef.current = false
    advanceRef.current()
  }

  const skipErroredRef = useRef(skipErrored)
  skipErroredRef.current = skipErrored

  /**
   * Crea el reproductor oficial de YouTube (una sola vez) cuando ya hay una
   * canción. A partir de ahí, los cambios de canción usan ``loadVideoById``.
   */
  const ensurePlayer = () => {
    if (playerRef.current || creatingPlayerRef.current) return
    const initialId = videoIdRef.current
    if (!initialId) return

    creatingPlayerRef.current = true
    void loadYouTubeApi().then((YT) => {
      creatingPlayerRef.current = false
      if (playerRef.current) return
      const latestId = videoIdRef.current
      if (!latestId) return
      const container = playerContainerRef.current
      if (!container) return

      const element = document.createElement('div')
      element.className = 'yt-player-el'
      container.appendChild(element)

      // Se crea vacío y en onReady se carga la canción con el segundo exacto
      // (reanuda al pasar de la TV al mini reproductor o al recargar).
      pendingVideoIdRef.current = latestId
      pendingStartRef.current = startSecondsRef.current

      const player = new YT.Player(element, {
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay: 1,
          mute: 0, // intenta sonar; si el navegador lo bloquea, cae a silencio
          playsinline: 1,
          rel: 0,
          controls: 0,
          disablekb: 1,
          iv_load_policy: 3,
          modestbranding: 1,
          enablejsapi: 1,
          origin: window.location.origin,
        },
        events: {
          onReady: (event) => {
            if (playerRef.current && playerRef.current !== event.target) return
            playerReadyRef.current = true
            setPlayerReady(true)

            const pending = pendingVideoIdRef.current ?? videoIdRef.current
            const startAt = pendingStartRef.current
            pendingVideoIdRef.current = null
            if (pending) {
              event.target.loadVideoById({ videoId: pending, startSeconds: startAt })
              markStart()
            }

            event.target.playVideo()
            if (activatedRef.current) {
              event.target.unMute()
              setMuted(false)
            }
            armSoundFallback()
          },
          onStateChange: (event) => {
            if (playerRef.current && playerRef.current !== event.target) return
            const state = event.data
            playerStateRef.current = state
            if (state === PLAYER_PLAYING) {
              lastPlayingAtRef.current = Date.now()
              lastCurrentTimeRef.current = event.target.getCurrentTime()
            }
            if (state === PLAYER_ENDED) {
              advanceRef.current()
            }
          },
          onError: (event) => {
            if (playerRef.current && playerRef.current !== event.target) return
            skipErroredRef.current(event.data)
          },
        },
      })
      playerRef.current = player
    })
  }

  // Carga la canción cuando cambia la actual.
  useEffect(() => {
    const player = playerRef.current
    if (!videoId) {
      pendingVideoIdRef.current = null
      pendingStartRef.current = 0
      if (player && playerReadyRef.current) player.stopVideo()
      return
    }

    if (player && playerReadyRef.current) {
      player.loadVideoById({ videoId, startSeconds })
      markStart()
    } else {
      pendingVideoIdRef.current = videoId
      pendingStartRef.current = startSeconds
      ensurePlayer()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId])

  // Limpieza del reproductor al desmontar.
  useEffect(() => {
    const container = playerContainerRef.current
    return () => {
      if (soundCheckRef.current) clearTimeout(soundCheckRef.current)
      creatingPlayerRef.current = false
      playerRef.current?.destroy()
      playerRef.current = null
      playerReadyRef.current = false
      if (container) container.innerHTML = ''
    }
  }, [])

  // Comandos del dashboard cuando la TV corre embebida en el panel.
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const data = event.data as
        | { type?: string; command?: string; on?: boolean }
        | null
      if (!data || typeof data !== 'object' || data.type !== 'mf-player-command') return
      const player = playerRef.current
      if (!player) return

      if (data.command === 'set-sound') {
        if (data.on) {
          activateSound()
        } else {
          player.mute()
          setMuted(true)
        }
      } else if (data.command === 'play') {
        player.playVideo()
      } else if (data.command === 'pause') {
        player.pauseVideo()
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Avisa al backend cuando se cierra la TV real, para que el panel tome el
  // relevo sin esperar a que expire la presencia (180s).
  useEffect(() => {
    if (embedded) return
    const onHide = () => notifyTVClosed(slug, sessionIdRef.current)
    window.addEventListener('pagehide', onHide)
    return () => window.removeEventListener('pagehide', onHide)
  }, [slug, embedded])

  // La TV real registra presencia (con un id de sesión); el reproductor
  // embebido del panel no (así no se bloquea a sí mismo).
  const tvQuery = embedded
    ? '?panel=1'
    : `?sid=${encodeURIComponent(sessionIdRef.current)}`
  const tvSnapshotPath = `/client/${slug}/tv/${tvQuery}`

  /** Carga la cola desde el backend y sincroniza la canción actual. */
  const load = async (_initial: boolean) => {
    try {
      const data = await api<TVSnapshot>(tvSnapshotPath)
      setSnapshot(data)
      blockedRef.current = Boolean(data.access?.blocked)

      if (data.playing) {
        if (data.playing.id !== currentIdRef.current) {
          currentIdRef.current = data.playing.id
          setCurrentId(data.playing.id)
          markStart(data.playing)
        }
        autodjRef.current = false
      } else if (data.queue.length > 0) {
        const currentStillQueued = data.queue.some(
          (item) => item.id === currentIdRef.current,
        )
        if (currentIdRef.current === null || !currentStillQueued) {
          const first =
            data.queue.find((item) => item.status === 'approved') ?? data.queue[0]
          currentIdRef.current = first.id
          setCurrentId(first.id)
          void api(`/client/${slug}/playing/${first.id}/`, { method: 'POST' }).catch(
            () => {},
          )
          markStart(first)
        }
        autodjRef.current = false
      } else if (currentIdRef.current === null) {
        triggerAutoDJ()
      } else {
        // El backend no tiene playing ni cola, pero la canción local sigue
        // sonando (p. ej. el AutoDJ está buscando o hubo una transición desde
        // otra pestaña). NO cortamos lo que se está oyendo: pedimos AutoDJ y
        // dejamos que el WebSocket/resultado cambie la canción cuando llegue.
        triggerAutoDJ()
      }
    } catch {
      // El endpoint no está listo o el bar no existe.
    }
  }

  useEffect(() => {
    void load(true)
    // Polling de respaldo (20s); la actualización en tiempo real es por WS.
    // También mantiene fresca la presencia de la TV para el panel.
    const interval = setInterval(() => void load(false), 20000)
    return () => clearInterval(interval)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // WebSocket: actualiza cola y canción actual en tiempo real.
  useEffect(() => {
    if (!slug) return
    const wsUrl = import.meta.env.VITE_WS_URL ?? '/ws'
    const socket = new WebSocket(`${wsUrl}/queue/${slug}/`)
    socket.onmessage = (event) => {
      let data: unknown
      try {
        data = JSON.parse(event.data)
      } catch {
        return
      }
      const msg = data as {
        type?: string
        queue?: TVSnapshot['queue']
        playing?: TVSnapshot['playing']
      }
      if (msg.type !== 'queue.updated') return

      setSnapshot((prev) =>
        prev ? { ...prev, queue: msg.queue ?? [], playing: msg.playing ?? null } : prev,
      )

      const queue = msg.queue ?? []
      const stillInQueue = queue.some((q) => q.id === currentIdRef.current)

      if (msg.playing && msg.playing.id !== currentIdRef.current) {
        currentIdRef.current = msg.playing.id
        setCurrentId(msg.playing.id)
        markStart(msg.playing)
      } else if (!msg.playing && queue.length > 0 && !stillInQueue) {
        // Si ya estamos avanzando por un error/fin, no arrancamos otra canción
        // en paralelo (evita saltos dobles y play_count duplicado).
        if (advancingRef.current) return
        const first = queue[0]
        currentIdRef.current = first.id
        setCurrentId(first.id)
        void api(`/client/${slug}/playing/${first.id}/`, { method: 'POST' }).catch(() => {})
        markStart(first)
      } else if (!msg.playing && queue.length === 0) {
        triggerAutoDJRef.current()
      }
    }
    return () => socket.close()
  }, [slug])

  // Watchdog: NO corta por duración. Usa el estado/tiempo real del reproductor
  // y solo salta si el video no avanza (error trabado, "Ver en YouTube", etc.).
  useEffect(() => {
    const interval = setInterval(() => {
      if (currentIdRef.current === null) return
      const player = playerRef.current
      if (!player || !playerReadyRef.current) {
        // La API de YouTube no cargó o el jugador no está listo: si pasa el
        // tiempo, se trata como error para no dejar la pantalla congelada.
        if (
          document.visibilityState === 'visible' &&
          Date.now() - loadAtRef.current >= START_STALL_MS
        ) {
          skipErroredRef.current()
        }
        return
      }

      const state = player.getPlayerState()
      playerStateRef.current = state

      if (state === PLAYER_ENDED) {
        advanceRef.current()
        return
      }

      if (state === PLAYER_PLAYING) {
        const currentTime = player.getCurrentTime()
        if (currentTime !== lastCurrentTimeRef.current) {
          lastCurrentTimeRef.current = currentTime
          lastPlayingAtRef.current = Date.now()
        } else if (Date.now() - lastPlayingAtRef.current >= START_STALL_MS) {
          skipErroredRef.current()
        }
        return
      }

      // En segundo plano no saltamos: el navegador puede pausar el video y no
      // queremos cortar la canción. Al volver a la pestaña se reanuda.
      if (document.visibilityState !== 'visible') return

      const since = lastPlayingAtRef.current || loadAtRef.current
      if (Date.now() - since >= START_STALL_MS) {
        skipErroredRef.current()
        return
      }

      // Autorrecuperación: si debería estar sonando y no lo está, reintenta.
      player.playVideo()
    }, HEARTBEAT_MS)
    return () => clearInterval(interval)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Al volver a la pestaña, si la canción ya terminó avanza; si no, reanuda y
  // da margen al watchdog (no queremos saltar por el tiempo en segundo plano).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (currentIdRef.current === null) return
      const player = playerRef.current
      if (!player || !playerReadyRef.current) return
      if (player.getPlayerState() === PLAYER_ENDED) {
        advanceRef.current()
        return
      }
      lastPlayingAtRef.current = Date.now()
      lastCurrentTimeRef.current = player.getCurrentTime()
      player.playVideo()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Rotación de mensajes de marketing (uno a la vez, cada 6 segundos).
  const messages = snapshot?.messages ?? []
  useEffect(() => {
    if (messages.length <= 1) return
    setMessageIndex(0)
    const interval = setInterval(() => {
      setMessageIndex((prev) => (prev + 1) % messages.length)
    }, 6000)
    return () => clearInterval(interval)
  }, [messages.length])

  return (
    <div className={`tv${mini ? ' tv-mini' : ''}`}>
      <div className="player">
        <div ref={playerContainerRef} className="yt-host" />
        {(!videoId || !playerReady) && (
          <div className="empty-tv">
            <img src="/logo-solo.png" alt="MusicFlow" className="tv-logo" />
            <p>
              {blocked
                ? 'Servicio suspendido por falta de pago · contacta al administrador'
                : videoId
                  ? 'Cargando canción…'
                  : 'Cola vacía · esperando canciones…'}
            </p>
          </div>
        )}
      </div>

      {/* Mensaje de marketing rotativo (uno a la vez) */}
      {!mini && messages.length > 0 && (
        <div className="messages">
          <div key={messages[messageIndex]?.id} className="message">
            {messages[messageIndex]?.text}
          </div>
        </div>
      )}

      {/* Overlay inferior */}
      <div className="overlay">
        <div className="now-playing">
          {current ? (
            <>
              <div className="label">Sonando ahora</div>
              <div className="title">{current.playlist_item.title}</div>
              <div className="meta">
                {current.playlist_item.artist}
                {current.table_number ? ` · Mesa ${current.table_number}` : ''}
              </div>
            </>
          ) : (
            <div className="label">
              {blocked
                ? 'Servicio suspendido por falta de pago'
                : 'Cola vacía · esperando canciones…'}
            </div>
          )}
          <div className="controls">
            <button className="mute-btn" onClick={toggleMute}>
              {muted ? '🔇 Activar sonido' : '🔊 Sonido activado'}
            </button>
            {!mini && (
              <button className="mute-btn" onClick={toggleFullscreen}>
                {isFullscreen ? '⛶ Salir de pantalla completa' : '⛶ Pantalla completa'}
              </button>
            )}
          </div>
        </div>

        {!mini && upcoming.length > 0 && (
          <div className="next">
            <h3>
              <img src="/logo-solo.png" alt="" className="tv-mini-logo" /> Próximas
            </h3>
            {upcoming.slice(0, 4).map((item) => (
              <div key={item.id} className="next-item">
                <span className="pos">{item.position}</span>
                <span className="name">{item.playlist_item.title}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
