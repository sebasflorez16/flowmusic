/** Cliente HTTP del panel de administración (JWT con refresco automático). */

import type { Role } from '@/types'

const API_URL = import.meta.env.VITE_API_URL ?? '/api/v1'
const TOKEN_KEY = 'musicflow.superadmin.token'
const REFRESH_KEY = 'musicflow.superadmin.refresh'
const ROLE_KEY = 'musicflow.superadmin.role'
const EMAIL_KEY = 'musicflow.superadmin.email'

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

export function setTokens(access: string, refresh: string) {
  localStorage.setItem(TOKEN_KEY, access)
  localStorage.setItem(REFRESH_KEY, refresh)
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY)
  localStorage.removeItem(REFRESH_KEY)
  localStorage.removeItem(ROLE_KEY)
  localStorage.removeItem(EMAIL_KEY)
}

export function getRole(): Role | null {
  return (localStorage.getItem(ROLE_KEY) as Role) || null
}

export function setRole(role: Role) {
  localStorage.setItem(ROLE_KEY, role)
}

export function getEmail(): string | null {
  return localStorage.getItem(EMAIL_KEY)
}

export function setEmail(email: string) {
  localStorage.setItem(EMAIL_KEY, email)
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

function extractError(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null
  const d = body as Record<string, unknown>
  if (typeof d.detail === 'string') return d.detail
  if (Array.isArray(d.non_field_errors) && d.non_field_errors.length) {
    return String(d.non_field_errors[0])
  }
  for (const v of Object.values(d)) {
    if (Array.isArray(v) && v.length) return String(v[0])
  }
  return null
}

/** Renueva el access token usando el refresh. */
async function tryRefresh(): Promise<boolean> {
  const refresh = localStorage.getItem(REFRESH_KEY)
  if (!refresh) return false
  try {
    const response = await fetch(`${API_URL}/auth/refresh/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh }),
    })
    if (!response.ok) return false
    const data = (await response.json()) as { access?: string; refresh?: string }
    if (!data.access) return false
    setTokens(data.access, data.refresh ?? refresh)
    return true
  } catch {
    return false
  }
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  headers.set('Content-Type', 'application/json')
  const token = getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  const response = await fetch(`${API_URL}${path}`, { ...options, headers })

  // Token vencido: intenta refrescar una vez y reintenta. Las rutas de auth
  // (login/refresh) no se refrescan para no perder el mensaje de error.
  if (response.status === 401 && !path.startsWith('/auth/')) {
    if (await tryRefresh()) {
      return api<T>(path, options)
    }
    if (token) {
      // Sesión no recuperable: vuelve al login (recarga limpia).
      clearToken()
      window.location.reload()
    }
    throw new ApiError('Sesión expirada. Inicia sesión de nuevo.', 401)
  }

  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new ApiError(extractError(body) ?? response.statusText, response.status)
  }
  return (await response.json()) as T
}
