import { useEffect, useRef, useState } from 'react'
import { Maximize2, Minimize2, MonitorPlay, Volume2, VolumeX } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { useAuth } from '@/stores/auth'

interface PresenceResponse {
  tv_present: boolean
}

/**
 * Reproductor de respaldo dentro del panel del dueño.
 *
 * El diseño original usa dos pestañas (panel + TV). Muchos bares no tienen TV y
 * dejan solo el panel abierto; en ese caso la música se quedaba trabada porque
 * nadie avanzaba la cola. Este componente embebe la vista TV en modo mini
 * cuando no hay una TV real conectada.
 *
 * - Si hay TV (`tv_present`): no reproduce nada en el panel (evita audio doble).
 * - Si no hay TV: reproduce y avanza la cola desde la misma pestaña del panel.
 * - La TV real registra presencia al consultar `/tv/`; al cerrarse avisa con un
 *   beacon para que el panel tome el relevo de inmediato.
 */
export function PlayerBar() {
  const slug = useAuth((s) => s.tenant?.slug)
  const tvBase = import.meta.env.VITE_TV_URL ?? 'http://localhost:5175'
  const tvUrl = slug ? `${tvBase}/tv/${slug}` : null

  const [tvPresent, setTvPresent] = useState<boolean | null>(null)
  const [expanded, setExpanded] = useState(true)
  const [soundOn, setSoundOn] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)

  // Consulta periódica de presencia de la TV real.
  useEffect(() => {
    if (!slug) return
    let cancelled = false

    const check = async () => {
      try {
        const data = await api<PresenceResponse>(`/client/${slug}/player-presence/`)
        if (!cancelled) setTvPresent(data.tv_present)
      } catch {
        if (!cancelled) setTvPresent(null)
      }
    }

    void check()
    // Cada 3s: si aparece/desaparece la TV, el panel toma o cede el relevo
    // casi al instante y se evita audio doble.
    const interval = setInterval(() => void check(), 3000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [slug])

  /** Envía un comando al reproductor embebido (mute/play/pause). */
  const command = (payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    try {
      win.postMessage(
        { type: 'mf-player-command', ...payload },
        new URL(tvBase).origin,
      )
    } catch {
      win.postMessage({ type: 'mf-player-command', ...payload }, '*')
    }
  }

  const toggleSound = () => {
    const next = !soundOn
    command({ command: 'set-sound', on: next })
    setSoundOn(next)
  }

  if (!slug || !tvUrl || tvPresent === null) return null

  if (tvPresent) {
    return (
      <div className="glass fixed bottom-4 right-4 z-40 w-[320px] max-w-[calc(100vw-2rem)] rounded-xl border p-3 shadow-xl">
        <p className="text-xs font-semibold">TV conectada</p>
        <p className="mt-1 text-xs text-muted-foreground">
          La música se está reproduciendo en la pantalla del bar.
        </p>
        <Button variant="secondary" size="sm" className="mt-3 w-full" asChild>
          <a href={tvUrl} target="_blank" rel="noopener noreferrer">
            <MonitorPlay className="h-4 w-4" /> Abrir TV
          </a>
        </Button>
      </div>
    )
  }

  return (
    <div className="glass fixed bottom-4 right-4 z-40 w-[360px] max-w-[calc(100vw-2rem)] rounded-xl border p-2 shadow-xl">
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold">Reproductor del panel</p>
          <p className="text-[10px] text-muted-foreground">
            Sin TV: este panel mantiene la música y la cola avanzando.
          </p>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={toggleSound}
            aria-label="Sonido"
          >
            {soundOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? 'Minimizar' : 'Expandir'}
          >
            {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7" asChild>
            <a href={tvUrl} target="_blank" rel="noopener noreferrer" aria-label="Abrir TV">
              <MonitorPlay className="h-4 w-4" />
            </a>
          </Button>
        </div>
      </div>
      <iframe
        ref={iframeRef}
        src={`${tvUrl}?panel=1&mini=1`}
        title="Reproductor de música"
        className={`w-full rounded-lg bg-black ${expanded ? 'h-[180px]' : 'h-[90px]'}`}
        allow="autoplay; encrypted-media"
      />
    </div>
  )
}
