import { useCallback, useEffect, useRef, useState } from 'react'

import { ListPlus, Play, Plus } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { api } from '@/lib/api'
import type { PlaylistItem, YouTubeResult } from '@/lib/types'
import { useAuth } from '@/stores/auth'
import { useQueue } from '@/stores/queue'

/**
 * Página de gestión de la playlist (catálogo de canciones aprobadas).
 *
 * Permite buscar, ver y agregar canciones desde YouTube (por URL o ID). El
 * backend extrae el ID y autocompleta título/artista vía oEmbed.
 */
export function PlaylistPage() {
  const [items, setItems] = useState<PlaylistItem[]>([])
  const [query, setQuery] = useState('')
  const [youtubeUrl, setYoutubeUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const enqueuePlaylist = useQueue((s) => s.enqueuePlaylist)
  const slug = useAuth((s) => s.tenant?.slug)

  // Búsqueda en YouTube (Innertube) con debounce.
  const [results, setResults] = useState<YouTubeResult[]>([])
  const [searching, setSearching] = useState(false)
  const [playingId, setPlayingId] = useState<string | null>(null)
  const [queueingId, setQueueingId] = useState<string | null>(null)
  const [queueMsg, setQueueMsg] = useState<string | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const fetchItems = useCallback(async () => {
    try {
      setItems(await api<PlaylistItem[]>('/music/playlist/'))
    } catch {
      setItems([])
    }
  }, [])

  useEffect(() => {
    void fetchItems()
  }, [fetchItems])

  // Búsqueda en YouTube con debounce de 400ms.
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setResults([])
      return
    }
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(async () => {
      setSearching(true)
      try {
        const slugParam = slug ? `&slug=${encodeURIComponent(slug)}` : ''
        setResults(
          await api<YouTubeResult[]>(
            `/client/search/?q=${encodeURIComponent(q)}${slugParam}`,
          ),
        )
      } catch {
        setResults([])
      } finally {
        setSearching(false)
      }
    }, 400)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [query, slug])

  /** Agrega una canción a partir de una URL o ID de YouTube. */
  const handleAdd = async () => {
    const value = youtubeUrl.trim()
    if (!value) return

    setAdding(true)
    setError(null)
    try {
      await api<PlaylistItem>('/music/playlist/', {
        method: 'POST',
        body: JSON.stringify({ url: value }),
      })
      setYoutubeUrl('')
      await fetchItems()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo agregar la canción')
    } finally {
      setAdding(false)
    }
  }

  /** Reproduce un resultado de YouTube de inmediato. */
  const playYouTube = async (item: YouTubeResult) => {
    setPlayingId(item.youtube_id)
    try {
      await api('/music/play-youtube/', {
        method: 'POST',
        body: JSON.stringify(item),
      })
      await fetchItems()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo reproducir')
    } finally {
      setPlayingId(null)
    }
  }

  /** Agrega un resultado de YouTube al final de la cola (sin reproducir). */
  const queueYouTube = async (item: YouTubeResult) => {
    setQueueingId(item.youtube_id)
    try {
      await api('/music/queue-add-youtube/', {
        method: 'POST',
        body: JSON.stringify(item),
      })
      setQueueMsg(`✓ "${item.title}" agregada a la cola`)
      setTimeout(() => setQueueMsg(null), 2500)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo agregar a la cola')
    } finally {
      setQueueingId(null)
    }
  }

  /** Agrega una canción del catálogo al final de la cola (sin reproducir). */
  const queueCatalog = async (item: PlaylistItem) => {
    setQueueingId(item.youtube_id)
    try {
      await api('/music/queue-add-youtube/', {
        method: 'POST',
        body: JSON.stringify({
          youtube_id: item.youtube_id,
          title: item.title,
          artist: item.artist,
          duration_seconds: item.duration_seconds,
          thumbnail_url: item.thumbnail_url,
        }),
      })
      setQueueMsg(`✓ "${item.title}" agregada a la cola`)
      setTimeout(() => setQueueMsg(null), 2500)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo agregar a la cola')
    } finally {
      setQueueingId(null)
    }
  }

  const filtered = items.filter(
    (item) =>
      item.title.toLowerCase().includes(query.toLowerCase()) ||
      item.artist.toLowerCase().includes(query.toLowerCase()),
  )

  return (
    <div className="space-y-4">
      {/* Agregar canción desde YouTube */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Agregar canción desde YouTube</CardTitle>
        </CardHeader>
        <CardContent className="flex gap-2">
          <Input
            value={youtubeUrl}
            onChange={(e) => setYoutubeUrl(e.target.value)}
            placeholder="Pega una URL o ID de YouTube"
            onKeyDown={(e) => e.key === 'Enter' && handleAdd()}
          />
          <Button onClick={handleAdd} disabled={adding}>
            <Plus className="h-4 w-4" /> {adding ? 'Agregando…' : 'Agregar'}
          </Button>
        </CardContent>
        {error && <CardContent className="pt-0 text-sm text-destructive">{error}</CardContent>}
      </Card>

      {/* Buscar en YouTube */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Buscar en YouTube y reproducir</CardTitle>
        </CardHeader>
        <CardContent>
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Busca una canción o artista para ponerla ahora…"
            className="mb-4"
          />

          {searching && (
            <p className="mb-2 text-sm text-muted-foreground">Buscando…</p>
          )}

          {query.trim() && !searching && results.length > 0 && (
            <ul className="space-y-2">
              {results.map((item) => (
                <li key={item.youtube_id} className="glass flex items-center gap-3 rounded-lg p-3">
                  <img
                    src={item.thumbnail_url}
                    alt=""
                    className="h-10 w-10 shrink-0 rounded object-cover"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{item.title}</p>
                    <p className="truncate text-xs text-muted-foreground">{item.artist}</p>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => void queueYouTube(item)}
                    disabled={queueingId === item.youtube_id}
                    aria-label="Agregar a la cola"
                    title="Agregar a la cola"
                  >
                    <ListPlus className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="default"
                    size="icon"
                    onClick={() => void playYouTube(item)}
                    disabled={playingId === item.youtube_id}
                    aria-label="Reproducir ahora"
                    title="Reproducir ahora"
                  >
                    <Play className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {query.trim() && !searching && results.length === 0 && (
            <p className="text-sm text-muted-foreground">Sin resultados. Prueba otra búsqueda.</p>
          )}

          {queueMsg && (
            <p className="mt-3 text-sm text-emerald-500">{queueMsg}</p>
          )}
        </CardContent>
      </Card>

      {/* Catálogo */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Catálogo de canciones</CardTitle>
        </CardHeader>
        <CardContent>
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar por título o artista…"
            className="mb-4"
          />

          {filtered.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              No hay canciones en el catálogo
            </p>
          ) : (
            <ul className="space-y-2">
              {filtered.map((item) => (
                <li key={item.id} className="glass flex items-center gap-3 rounded-lg p-3">
                  <img
                    src={item.thumbnail_url}
                    alt=""
                    className="h-10 w-10 shrink-0 rounded object-cover"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{item.title}</p>
                    <p className="truncate text-xs text-muted-foreground">{item.artist}</p>
                  </div>
                  <Badge variant="muted">{item.duration_seconds}s</Badge>
                  <Badge variant={item.autodj_approved ? 'accent' : 'muted'}>
                    {item.autodj_approved ? 'AutoDJ' : 'Manual'}
                  </Badge>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => void queueCatalog(item)}
                    disabled={queueingId === item.youtube_id}
                    aria-label="Agregar a la cola"
                    title="Agregar a la cola"
                  >
                    <ListPlus className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="default"
                    size="icon"
                    onClick={() => void enqueuePlaylist(item.id)}
                    aria-label="Reproducir ahora"
                    title="Reproducir ahora"
                  >
                    <Play className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {queueMsg && (
            <p className="mt-3 text-sm text-emerald-500">{queueMsg}</p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
