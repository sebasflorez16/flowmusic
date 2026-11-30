/** Tipos del panel del superadmin. */

export type Role = 'superadmin' | 'socio' | 'vendedor'

export interface Summary {
  income: number
  expenses: number
  profit: number
  mrr: number
  counts: { active: number; past_due: number; canceled: number }
  by_method: Record<string, number>
}

export interface AdminTenant {
  id: number
  name: string
  slug: string
  phone: string
  plan: string
  subscription_status: string
  next_billing_date: string | null
  last_payment: string | null
  max_tables: number
  included_tables: number
  access_status: 'sin_fecha' | 'activo' | 'gracia' | 'vencido' | 'cancelado'
  days_until_due: number | null
  last_active_date: string | null
}

/** Un día de uso del bar (serie diaria). */
export interface UsageDay {
  date: string
  active: boolean
  songs_played: number
  song_requests: number
  autodj_songs: number
  tv_pings: number
}

/** Resumen de uso diario, estado de acceso y cobro de un bar. */
export interface UsageRow {
  id: number
  name: string
  slug: string
  plan: string
  subscription_status: string
  next_billing_date: string | null
  access_status: 'sin_fecha' | 'activo' | 'gracia' | 'vencido' | 'cancelado'
  days_until_due: number | null
  last_active_date: string | null
  usage_status: 'activo' | 'bajo' | 'inactivo' | 'sin_datos'
  active_days_7d: number
  active_days_30d: number
  songs_played_7d: number
  song_requests_7d: number
  autodj_songs_7d: number
  songs_played_30d: number
  avg_songs_per_active_day_30d: number
  monthly_total: number
  last_payment: string | null
  paid_this_month: number
  series: UsageDay[]
}

export interface OverdueBar {
  id: number
  name: string
  plan: string
  phone: string
  next_billing_date: string
  days_overdue: number
}

export interface Staff {
  id: number
  email: string
  role: string
  is_active: boolean
  date_joined: string
}

/** Bar afiliado por un mercaderista. */
export interface VendorBar {
  id: number
  name: string
  plan: string
  subscription_status: string
  monthly_total: number
}

/** Mes liquidado de un mercaderista (ventas + comisión). */
export interface VendorMonth {
  period: string
  sales: number
  commission: number
  paid: boolean
}

/** Panel completo de un mercaderista. */
export interface VendorDashboard {
  id: number
  email: string
  commission_rate: string
  is_active: boolean
  bars_count: number
  bars: VendorBar[]
  current: VendorMonth | null
  history: VendorMonth[]
}

/** Fila de la lista de mercaderistas (gestión). */
export interface VendorSummary {
  id: number
  email: string
  commission_rate: string
  is_active: boolean
  bars_count: number
  month_sales: number
  month_commission: number
  current_period_paid: boolean
}

export interface LoginResponse {
  access: string
  refresh: string
  role: Role
  email: string
}
