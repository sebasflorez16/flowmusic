import { useEffect, useRef, useState } from 'react'

import { api } from '@/api'
import type { QueueItem, TVSnapshot } from '@/types'

/** Estados del reproductor de YouTube (IFrame API). */
const PLAYER_UNSTARTED = -1
const PLAYER_ENDED = 0
const PLAYER_PLAYING = 1
/** Duración por defecto (seg) si la canción no trae duración. */
const DEFAULT_DURATION = 180

/**
 * Vista TV: reproduce la cola de YouTube en pantalla completa.
 *
 * Robustez frente a pestañas en segundo plano: el avance no depende de un único
 * ``setTimeout`` (que el navegador puede retrasar), sino de un "heartbeat" que
 * compara el tiempo real transcurrido con la duración de la canción. Al volver
 * a la pestaña se re-sincroniza. Además detecta errores de YouTube (video no
 * reproducible) y salta automáticamente a la siguiente del AutoDJ.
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
  // Timestamp real en que empezó la canción actual (para el heartbeat).
  const startedAtRef = useRef<number>(Date.now())
  const durationRef = useRef<number>(DEFAULT_DURATION * 1000)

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

  /** Activa o silencia el sonido. Activar cuenta como interacción del usuario. */
  const toggleMute = () => {
    if (muted) {
      // El clic da la "activación de usuario" necesaria para sonar.
      activatedRef.current = true
      sendCommand('unMute')
      sendCommand('playVideo')
      setMuted(false)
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
    if (soundCheckRef.current) clearTimeout(soundCheckRef.current)
    soundCheckRef.current = setTimeout(() => {
      if (playerStateRef.current !== PLAYER_PLAYING) {
        setPlayMode('muted')
      }
    }, 4000)
  }

  /** Marca el inicio de la canción actual para el heartbeat. */
  const markStart = (item: QueueItem) => {
    startedAtRef.current = Date.now()
    durationRef.current = (item.playlist_item.duration_seconds || DEFAULT_DURATION) * 1000
    playerStateRef.current = PLAYER_UNSTARTED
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
    const next = idx >= 0 ? queue[idx + 1] : undefined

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

  // Detecta fin del video y errores de YouTube (postMessage).
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return
      let data: unknown
      try {
        data = JSON.parse(event.data)
      } catch {
        return
      }
      const info = (
        data as {
          info?: {
            eventType?: string
            eventArgs?: { playerState?: number; data?: number }
          }
        }
      )?.info

      if (info?.eventType === 'onStateChange') {
        playerStateRef.current = info.eventArgs?.playerState ?? PLAYER_UNSTARTED
        if (info.eventArgs?.playerState === PLAYER_ENDED) {
          advanceRef.current()
        }
      }

      // Error de YouTube (video no reproducible / embed bloqueado / eliminado):
      // salta a la siguiente o pide otra al AutoDJ.
      if (info?.eventType === 'onError') {
        const endedId = currentIdRef.current
        if (endedId) {
          void api(`/client/${slug}/played/${endedId}/`, { method: 'POST' }).catch(() => {})
        }
        currentIdRef.current = null
        setCurrentId(null)
        triggerAutoDJRef.current()
      }
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])

  // Heartbeat: avanza según el tiempo real transcurrido, robusto al throttling
  // de pestañas en segundo plano (setInterval en background se limita a ~1/min,
  // pero al volver a primer plano se dispara de inmediato y corrige el avance).
  useEffect(() => {
    const interval = setInterval(() => {
      if (currentIdRef.current === null) return
      if (
        Date.now() - startedAtRef.current >= durationRef.current ||
        playerStateRef.current === PLAYER_ENDED
      ) {
        advanceRef.current()
        return
      }
      // Autorrecuperación: si la canción debería estar sonando y no lo está
      // (el navegador o YouTube ignoró el autoplay), la arranca de nuevo.
      if (playerStateRef.current !== PLAYER_PLAYING) {
        sendCommand('playVideo')
      }
    }, 3000)
    return () => clearInterval(interval)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Al volver a la pestaña (visibilitychange), re-sincroniza: si la canción ya
  // terminó mientras la pestaña estaba en segundo plano, avanza de inmediato.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (currentIdRef.current !== null && Date.now() - startedAtRef.current >= durationRef.current) {
        advanceRef.current()
      } else if (currentIdRef.current !== null) {
        // Al volver a la pestaña, reanuda por si el navegador la había pausado.
        sendCommand('playVideo')
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Carga la cola desde el backend. */
  const load = async (initial: boolean) => {
    try {
      const data = await api<TVSnapshot>(`/client/${slug}/tv/`)
      setSnapshot(data)

      if (initial) {
        if (data.playing) {
          currentIdRef.current = data.playing.id
          setCurrentId(data.playing.id)
          markStart(data.playing)
        } else if (data.queue.length > 0) {
          const first = data.queue[0]
          currentIdRef.current = first.id
          setCurrentId(first.id)
          void api(`/client/${slug}/playing/${first.id}/`, { method: 'POST' }).catch(() => {})
          markStart(first)
        }
      }

      if (!data.playing && data.queue.length === 0) {
        triggerAutoDJ()
      } else if (data.queue.length > 0) {
        autodjRef.current = false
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
    ? `https://www.youtube.com/embed/${videoId}?autoplay=1${playMode === 'muted' ? '&mute=1' : ''}&playsinline=1&rel=0&controls=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`
    : null

  return (
    <div className="tv">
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
      {messages.length > 0 && (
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
            <button className="mute-btn" onClick={toggleFullscreen}>
              {isFullscreen ? '⛶ Salir de pantalla completa' : '⛶ Pantalla completa'}
            </button>
          </div>
        </div>

        {upcoming.length > 0 && (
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
