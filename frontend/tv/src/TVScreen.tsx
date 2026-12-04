import { useEffect, useRef, useState } from 'react'

import { api, notifyTVClosed } from '@/api'
import type { QueueItem, TVSnapshot } from '@/types'

/** Estados del reproductor de YouTube (IFrame API). */
const PLAYER_UNSTARTED = -1
const PLAYER_ENDED = 0
const PLAYER_PLAYING = 1

/** Si el video no llega a reproducir en este tiempo, se asume error y se salta. */
const START_STALL_MS = 15000
/** Cada cuánto revisa el estado el heartbeat. */
const HEARTBEAT_MS = 3000

/**
 * Vista TV: reproduce la cola de YouTube en pantalla completa.
 *
 * El avance se basa en el evento real de fin de YouTube (``ENDED``) y en saltar
 * cuando el video no puede reproducirse; NO corta por duración estimada (eso
 * cortaba canciones a mitad cuando la duración de YouTube venía mal o en 0).
 * Un watchdog detecta videos que se quedan en "Ver en YouTube"/cargando y salta
 * a la siguiente canción de la cola o al AutoDJ, sin dejar la música parada.
 *
 * También puede correr embebida dentro del panel del dueño (``?panel=1``) para
 * que el panel reproduzca y avance cuando el bar no tiene TV física.
 */
export function TVScreen() {
  const [snapshot, setSnapshot] = useState<TVSnapshot | null>(null)
  const [currentId, setCurrentId] = useState<number | null>(null)
  const [messageIndex, setMessageIndex] = useState(0)
  // Siempre arranca en silencio: los navegadores bloquean el autoplay CON
  // sonido hasta que el usuario interactúa una vez. En silencio el autoplay
  // es siempre confiable.
  const [muted, setMuted] = useState<boolean>(true)
  const [isFullscreen, setIsFullscreen] = useState(false)
  // 'sound' = intenta autoplay con sonido (kiosco configurado); 'muted' = el
  // navegador lo bloqueó, se reproduce en silencio para que NUNCA se pare.
  const [playMode, setPlayMode] = useState<'sound' | 'muted'>('sound')

  // Modo embebido: la TV se carga dentro del panel del dueño (iframe) para que
  // el panel también reproduzca/avance cuando no hay una TV física.
  const params = new URLSearchParams(window.location.search)
  const embedded = window.self !== window.top || params.get('panel') === '1'
  const mini = params.get('mini') === '1'

  const currentIdRef = useRef<number | null>(null)
  const queueRef = useRef<QueueItem[]>([])
  const advancingRef = useRef(false)
  const autodjRef = useRef(false)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const mutedRef = useRef(muted)
  // ¿El usuario ya interactuó (tocó "Activar sonido") en esta carga de página?
  // Solo entonces se puede desmutear sin que el navegador pause el video.
  const activatedRef = useRef(false)
  // Temporizador que comprueba si arrancó con sonido (si no, cae a silencio).
  const soundCheckRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Estado actual del reproductor (se actualiza con onStateChange).
  const playerStateRef = useRef<number>(PLAYER_UNSTARTED)
  // Cuándo empezó a cargar la canción y cuándo se vio por última vez en PLAYING.
  const loadAtRef = useRef<number>(Date.now())
  const lastPlayingAtRef = useRef<number>(0)
  // Anti-duplicado del salto por error para la misma canción.
  const lastErroredRef = useRef<{ id: number; at: number } | null>(null)
  // ID de esta pestaña de TV: evita que el cierre de una TV vieja borre la
  // presencia de una TV nueva (dos pantallas, recargas, etc.).
  const sessionIdRef = useRef<string>(
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )

  // Extrae el slug de la URL: /tv/<slug>
  const slug = window.location.pathname.split('/')[2] ?? ''

  useEffect(() => {
    queueRef.current = snapshot?.queue ?? []
  }, [snapshot])

  useEffect(() => {
    mutedRef.current = muted
  }, [muted])

  /** Envía un comando al reproductor de YouTube vía postMessage. */
  const sendCommand = (func: string, args: unknown[] = []) => {
    const iframe = iframeRef.current
    if (iframe?.contentWindow) {
      iframe.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func, args }),
        '*',
      )
    }
  }

  /**
   * Si al intentar activar el sonido el navegador bloquea el autoplay (el
   * video se pausa), vuelve a silencio para que la canción NUNCA se quede
   * detenida (y el watchdog no la confunda con un video roto).
   */
  const armSoundFallback = () => {
    if (soundCheckRef.current) clearTimeout(soundCheckRef.current)
    soundCheckRef.current = setTimeout(() => {
      if (playerStateRef.current !== PLAYER_PLAYING) {
        setPlayMode('muted')
      }
    }, 4000)
  }

  /** Activa o silencia el sonido. Activar cuenta como interacción del usuario. */
  const toggleMute = () => {
    if (muted) {
      // El clic da la "activación de usuario" necesaria para sonar.
      activatedRef.current = true
      sendCommand('unMute')
      sendCommand('playVideo')
      setMuted(false)
      armSoundFallback()
    } else {
      sendCommand('mute')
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

  // Mantiene el estado del botón sincronizado con el Fullscreen API.
  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  // Cualquier primer clic/tap/tecla en la página activa el sonido (el navegador
  // exige un gesto una vez). Así no hay que buscar el botón.
  useEffect(() => {
    const activate = () => {
      if (activatedRef.current) return
      activatedRef.current = true
      sendCommand('unMute')
      sendCommand('playVideo')
      setMuted(false)
      armSoundFallback()
    }
    window.addEventListener('pointerdown', activate, { once: true })
    window.addEventListener('keydown', activate, { once: true })
    return () => {
      window.removeEventListener('pointerdown', activate)
      window.removeEventListener('keydown', activate)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * Al cargar un video nuevo: fuerza el arranque y restaura el sonido.
   *
   * YouTube a veces ignora `autoplay=1` al cambiar de video (sobre todo si la
   * pestaña perdió el foco), así que además del parámetro enviamos el comando
   * `playVideo` varias veces, por si el reproductor tarda en estar listo.
   */
  const handleIframeLoad = () => {
    playerStateRef.current = PLAYER_UNSTARTED
    loadAtRef.current = Date.now()
    lastPlayingAtRef.current = 0
    // Fuerza el arranque con varios reintentos.
    for (const delay of [300, 900, 1600, 2600]) {
      setTimeout(() => sendCommand('playVideo'), delay)
    }
    // Desmutear si el usuario ya interactuó (su clic da la activación necesaria).
    if (!mutedRef.current && activatedRef.current) {
      for (const delay of [500, 1200, 2000]) {
        setTimeout(() => sendCommand('unMute'), delay)
      }
    }

    // Si intentamos con sonido y a los 4s no está reproduciendo, el navegador
    // bloqueó el audio: caemos a silencio para que la música NUNCA se quede
    // sin arrancar. (Si el navegador permite autoplay con sonido, no se dispara.)
    armSoundFallback()
  }

  /** Marca el inicio de la canción actual para el watchdog de arranque. */
  const markStart = (_item: QueueItem) => {
    loadAtRef.current = Date.now()
    lastPlayingAtRef.current = 0
    playerStateRef.current = PLAYER_UNSTARTED
    lastErroredRef.current = null
  }

  /** Pide al AutoDJ una canción del género del bar cuando la cola queda vacía. */
  const triggerAutoDJ = () => {
    if (autodjRef.current) return
    autodjRef.current = true
    void api<TVSnapshot>(`/client/${slug}/autodj/`, { method: 'POST' })
      .then((generated) => {
        autodjRef.current = false
        setSnapshot(generated)
        if (generated.playing) {
          currentIdRef.current = generated.playing.id
          setCurrentId(generated.playing.id)
          markStart(generated.playing)
        }
      })
      .catch(() => {
        autodjRef.current = false
      })
  }

  /** Avanza a la siguiente canción de la cola (con guarda anti-doble). */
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
      // Si el ítem actual ya no está en la cola (otra pestaña avanzó o el
      // backend lo marcó), retoma la primera canción aprobada en espera.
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
   * Usa ``advance()`` (no ``triggerAutoDJ()``) para primero intentar la
   * siguiente canción de la cola; si no hay, ``advance()`` marca como
   * reproducida y pide una nueva al AutoDJ. Así el error nunca deja la música
   * detenida aunque haya canciones aprobadas esperando.
   */
  const skipErrored = (errorCode?: number) => {
    const erroredId = currentIdRef.current
    if (erroredId === null) return

    const last = lastErroredRef.current
    if (last && last.id === erroredId && Date.now() - last.at < 1500) return
    lastErroredRef.current = { id: erroredId, at: Date.now() }

    // Reporta el video roto al backend: lo marca como reproducido y lo excluye
    // unos días para que el AutoDJ/buscador no lo vuelvan a ofrecer.
    const codeQuery = errorCode ? `?code=${errorCode}` : ''
    void api(`/client/${slug}/error/${erroredId}/${codeQuery}`, { method: 'POST' }).catch(
      () => {},
    )

    // Evita que el guard de 1.5s de `advance` bloquee errores consecutivos.
    advancingRef.current = false
    advanceRef.current()
  }

  const skipErroredRef = useRef(skipErrored)
  skipErroredRef.current = skipErrored

  // Detecta fin del video y errores de YouTube (postMessage).
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      let data: unknown = event.data
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data)
        } catch {
          return
        }
      }
      if (!data || typeof data !== 'object') return

      // Comandos del dashboard cuando la TV corre embebida en el panel.
      const command = data as { type?: string; command?: string; on?: boolean }
      if (command.type === 'mf-player-command') {
        if (command.command === 'set-sound') {
          if (command.on) {
            activatedRef.current = true
            sendCommand('unMute')
            sendCommand('playVideo')
            setMuted(false)
            armSoundFallback()
          } else {
            sendCommand('mute')
            setMuted(true)
          }
        } else if (command.command === 'play') {
          sendCommand('playVideo')
        } else if (command.command === 'pause') {
          sendCommand('pauseVideo')
        }
        return
      }

      // Formato clásico del iframe (`{"event":"onStateChange","info":1}`) y
      // formato nuevo (`{"info":{"eventType":"...","eventArgs":...}}`). Se
      // soportan ambos para que el salto por error y el fin real funcionen en
      // cualquier versión del reproductor de YouTube.
      const legacy = data as { event?: string; info?: unknown }
      if (legacy.event === 'onStateChange' && typeof legacy.info === 'number') {
        const state = legacy.info
        playerStateRef.current = state
        if (state === PLAYER_PLAYING) {
          lastPlayingAtRef.current = Date.now()
        }
        if (state === PLAYER_ENDED) {
          advanceRef.current()
        }
        return
      }
      if (legacy.event === 'onError') {
        skipErroredRef.current(
          typeof legacy.info === 'number' ? legacy.info : undefined,
        )
        return
      }

      const info = (
        data as {
          info?: {
            eventType?: string
            eventArgs?: { playerState?: number; data?: number }
          }
        }
      ).info
      if (!info || typeof info !== 'object') return

      if (info.eventType === 'onStateChange') {
        const state = info.eventArgs?.playerState ?? PLAYER_UNSTARTED
        playerStateRef.current = state
        if (state === PLAYER_PLAYING) {
          lastPlayingAtRef.current = Date.now()
        }
        if (state === PLAYER_ENDED) {
          advanceRef.current()
        }
      }

      // Error de YouTube (no embebible / eliminado / fallo del reproductor):
      // salta a la siguiente de la cola o pide otra al AutoDJ.
      if (info.eventType === 'onError') {
        skipErroredRef.current(info.eventArgs?.data)
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])

  // Watchdog: NO corta por duración (eso cortaba canciones a mitad cuando la
  // duración venía mal o en 0). Solo salta si el video no logra reproducirse o
  // se queda trabado. El fin real lo informa YouTube con el evento ENDED.
  useEffect(() => {
    const interval = setInterval(() => {
      if (currentIdRef.current === null) return

      const state = playerStateRef.current
      if (state === PLAYER_ENDED) {
        advanceRef.current()
        return
      }

      if (state === PLAYER_PLAYING) {
        lastPlayingAtRef.current = Date.now()
        return
      }

      // En segundo plano no saltamos: el navegador puede pausar el video y no
      // queremos cortar la canción. Al volver a la pestaña se reanuda.
      if (document.visibilityState !== 'visible') return

      // Si nunca arrancó (o se quedó cargando), se considera trabado/error.
      const since = lastPlayingAtRef.current || loadAtRef.current
      if (Date.now() - since >= START_STALL_MS) {
        skipErroredRef.current()
        return
      }

      // Autorrecuperación: si debería estar sonando y no lo está, reintenta.
      sendCommand('playVideo')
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
      if (playerStateRef.current === PLAYER_ENDED) {
        advanceRef.current()
        return
      }
      lastPlayingAtRef.current = Date.now()
      sendCommand('playVideo')
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // La TV real registra presencia (con un id de sesión); el reproductor
  // embebido del panel no (así no se bloquea a sí mismo). Ver `ClientTVView`.
  const tvQuery = embedded
    ? '?panel=1'
    : `?sid=${encodeURIComponent(sessionIdRef.current)}`
  const tvSnapshotPath = `/client/${slug}/tv/${tvQuery}`

  /** Carga la cola desde el backend y sincroniza la canción actual. */
  const load = async (_initial: boolean) => {
    try {
      const data = await api<TVSnapshot>(tvSnapshotPath)
      setSnapshot(data)

      if (data.playing) {
        if (data.playing.id !== currentIdRef.current) {
          currentIdRef.current = data.playing.id
          setCurrentId(data.playing.id)
          markStart(data.playing)
        }
        autodjRef.current = false
      } else if (data.queue.length > 0) {
        const currentStillQueued = data.queue.some((item) => item.id === currentIdRef.current)
        if (currentIdRef.current === null || !currentStillQueued) {
          const first = data.queue.find((item) => item.status === 'approved') ?? data.queue[0]
          currentIdRef.current = first.id
          setCurrentId(first.id)
          void api(`/client/${slug}/playing/${first.id}/`, { method: 'POST' }).catch(() => {})
          markStart(first)
        }
        autodjRef.current = false
      } else if (currentIdRef.current === null) {
        triggerAutoDJ()
      } else {
        // No hay reproducción ni cola: la canción local ya no está activa.
        currentIdRef.current = null
        setCurrentId(null)
        triggerAutoDJ()
      }
    } catch {
      // El endpoint no está listo o el bar no existe.
    }
  }

  useEffect(() => {
    void load(true)
    // Polling de respaldo (60s); la actualización en tiempo real es por WS.
    const interval = setInterval(() => void load(false), 60000)
    return () => {
      clearInterval(interval)
      if (soundCheckRef.current) clearTimeout(soundCheckRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Avisa al backend cuando se cierra la TV real, para que el panel pueda
  // tomar el relevo sin esperar a que expire la presencia (180s).
  useEffect(() => {
    if (embedded) return
    const onHide = () => notifyTVClosed(slug, sessionIdRef.current)
    window.addEventListener('pagehide', onHide)
    return () => window.removeEventListener('pagehide', onHide)
  }, [slug, embedded])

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
      const msg = data as { type?: string; queue?: TVSnapshot['queue']; playing?: TVSnapshot['playing'] }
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

  const current = snapshot?.queue.find((item) => item.id === currentId) ?? snapshot?.playing ?? null
  const upcoming = snapshot?.queue.filter((item) => item.id !== currentId) ?? []
  const videoId = current?.playlist_item.youtube_id
  const embedUrl = videoId
    ? `https://www.youtube.com/embed/${videoId}?autoplay=1${playMode === 'muted' ? '&mute=1' : ''}&playsinline=1&rel=0&controls=0&disablekb=1&iv_load_policy=3&modestbranding=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`
    : null

  return (
    <div className={`tv${mini ? ' tv-mini' : ''}`}>
      <div className="player">
        {embedUrl ? (
          <iframe
            key={current?.id}
            ref={iframeRef}
            src={embedUrl}
            title="YouTube player"
            allow="autoplay; encrypted-media; fullscreen"
            allowFullScreen
            onLoad={handleIframeLoad}
          />
        ) : (
          <div className="empty-tv">
            <img src="/logo-solo.png" alt="MusicFlow" className="tv-logo" />
            <p>Cola vacía · esperando canciones…</p>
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
            <div className="label">Cola vacía · esperando canciones…</div>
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
