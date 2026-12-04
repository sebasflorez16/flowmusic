/** Cliente HTTP para la vista TV (público por slug). */

const API_URL = import.meta.env.VITE_API_URL ?? '/api/v1'

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  headers.set('Content-Type', 'application/json')

  // Sin timeout, una petición colgada (p. ej. el AutoDJ buscando en YouTube)
  // bloqueaba los reintentos para siempre. 30s es suficiente con la caché.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30000)

  let response: Response
  try {
    response = await fetch(`${API_URL}${path}`, {
      ...options,
      headers,
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }
  return (await response.json()) as T
}

/**
 * Avisa al backend que la TV se cerró (beacon). Así el panel del dueño puede
 * tomar el relevo de inmediato sin esperar a que expire la presencia.
 */
export function notifyTVClosed(slug: string, sessionId?: string): void {
  const query = sessionId ? `?sid=${encodeURIComponent(sessionId)}` : ''
  const url = `${API_URL}/client/${slug}/tv-closed/${query}`
  if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
    navigator.sendBeacon(url)
  } else {
    void fetch(url, { method: 'POST', keepalive: true })
  }
}
