import { useEffect, useState, type FormEvent } from 'react'

import { api, clearToken, getEmail, getRole, getToken, setEmail, setRole, setTokens } from '@/api'
import { CreateBarForm } from '@/CreateBarForm'
import { VendorPanel } from '@/VendorPanel'
import { VendorsManager } from '@/VendorsManager'
import type { AdminTenant, LoginResponse, OverdueBar, Role, Staff, Summary, UsageRow } from '@/types'

type Tab = 'resumen' | 'bares' | 'uso' | 'cobrar' | 'cobros' | 'gastos' | 'socios' | 'vendedores'

const fmt = (n: number) =>
  '$' + n.toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 0 })

/**
 * Detecta si se entró por el portal de mercaderistas.
 *
 * Funciona con un subdominio (`vendedores.tudominio`) o con la ruta `/vendedor`
 * (ej. `https://panel.tudominio/vendedor`). En ese caso se muestra un acceso con
 * la marca de mercaderistas y solo se aceptan cuentas de vendedor.
 */
function isVendorEntry(): boolean {
  const host = window.location.hostname.toLowerCase()
  const path = window.location.pathname.toLowerCase()
  return host.startsWith('vendedores') || /(^|\/)vendedor(\/|$)/.test(path)
}

/** Página principal del superadmin. */
export default function App() {
  const vendorMode = isVendorEntry()
  const [token, setTok] = useState(getToken())
  const [role, setRoleState] = useState<Role | null>(getRole())
  const [email, setEmailState] = useState<string | null>(getEmail())
  const [tab, setTab] = useState<Tab>('resumen')
  const [summary, setSummary] = useState<Summary | null>(null)
  const [tenants, setTenants] = useState<AdminTenant[]>([])
  const [overdue, setOverdue] = useState<OverdueBar[]>([])
  const [usage, setUsage] = useState<UsageRow[]>([])

  const load = async () => {
    try {
      setSummary(await api<Summary>('/admin/summary/'))
    } catch {
      setSummary(null)
    }
    try {
      setTenants(await api<AdminTenant[]>('/admin/tenants/'))
    } catch {
      setTenants([])
    }
    try {
      setOverdue(await api<OverdueBar[]>('/admin/overdue/'))
    } catch {
      setOverdue([])
    }
    try {
      setUsage(await api<UsageRow[]>('/admin/usage/?days=14'))
    } catch {
      setUsage([])
    }
  }

  useEffect(() => {
    if (token) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])

  const onLogin = (data: LoginResponse) => {
    setTokens(data.access, data.refresh)
    setRole(data.role)
    setEmail(data.email)
    setRoleState(data.role)
    setEmailState(data.email)
    setTok(data.access)
    setTab('resumen')
  }

  if (!token) {
    return <Login onLogin={onLogin} vendorMode={vendorMode} />
  }

  const handleLogout = () => {
    clearToken()
    setTok(null)
    setRoleState(null)
    setEmailState(null)
  }

  // Los mercaderistas tienen su propio panel (solo ven lo suyo).
  if (role === 'vendedor') {
    return <VendorPanel email={email ?? ''} onLogout={handleLogout} />
  }

  const isSuperadmin = role === 'superadmin'

  return (
    <div className="layout">
      <div className="glass topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <img src="/logo-letra.png" alt="MusicFlow" style={{ height: 26 }} />
          <p style={{ color: 'var(--muted)', fontSize: 13 }}>
            {isSuperadmin ? 'Superadmin' : 'Socio'} · {email}
          </p>
        </div>
        <button className="btn ghost" onClick={handleLogout}>
          Cerrar sesión
        </button>
      </div>

      <nav style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        {(
          [
            ['resumen', 'Resumen'],
            ['bares', 'Bares'],
            ['uso', 'Uso'],
            ['cobrar', 'Por cobrar'],
            ['cobros', 'Cobros'],
            ['gastos', 'Gastos'],
            ['vendedores', 'Mercaderistas'],
            ...(isSuperadmin ? ([['socios', 'Socios']] as [Tab, string][]) : []),
          ] as [Tab, string][]
        ).map(([t, label]) => (
          <button
            key={t}
            className="btn ghost"
            style={tab === t ? { background: 'var(--purple)' } : undefined}
            onClick={() => setTab(t)}
          >
            {label}
            {t === 'cobrar' && overdue.length > 0 && (
              <span style={{ background: 'var(--red)', borderRadius: 999, padding: '0 6px', fontSize: 11 }}>
                {overdue.length}
              </span>
            )}
          </button>
        ))}
      </nav>

      {tab === 'resumen' && summary && (
        <div>
          <div className="cards">
            <Stat label="Ingresos del mes" value={fmt(summary.income)} color="var(--green)" />
            <Stat label="Gastos del mes" value={fmt(summary.expenses)} color="var(--red)" />
            <Stat label="Utilidad" value={fmt(summary.profit)} color="var(--teal)" />
            <Stat label="MRR" value={fmt(summary.mrr)} color="var(--purple)" />
            <Stat label="Bares activos" value={String(summary.counts.active)} color="var(--text)" />
          </div>
          <div className="glass panel">
            <h2>Ingresos por método</h2>
            <table>
              <thead>
                <tr>
                  <th>Método</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Efectivo</td>
                  <td>{fmt(summary.by_method.cash ?? 0)}</td>
                </tr>
                <tr>
                  <td>Tarjeta</td>
                  <td>{fmt(summary.by_method.card ?? 0)}</td>
                </tr>
                <tr>
                  <td>Transferencia</td>
                  <td>{fmt(summary.by_method.transfer ?? 0)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'bares' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <CreateBarForm onDone={load} />
          <div className="glass panel">
            <h2>Bares ({tenants.length})</h2>
            <div style={{ overflowX: 'auto' }}>
            <table>
              <thead>
                <tr>
                  <th>Nombre</th>
                  <th>Plan</th>
                  <th>Estado</th>
                  <th>Acceso</th>
                  <th>Última actividad</th>
                  <th>Mesas</th>
                  <th>Próxima facturación</th>
                  <th>Último pago</th>
                </tr>
              </thead>
              <tbody>
                {tenants.map((t) => (
                  <tr key={t.id}>
                    <td>{t.name}</td>
                    <td>{t.plan}</td>
                    <td>
                      <StatusBadge status={t.subscription_status} />
                    </td>
                    <td>
                      <AccessBadge status={t.access_status} days={t.days_until_due} />
                    </td>
                    <td>{t.last_active_date ?? '—'}</td>
                    <td>
                      <MaxTablesCell tenant={t} onDone={load} />
                    </td>
                    <td>{t.next_billing_date ?? '—'}</td>
                    <td>{t.last_payment ? new Date(t.last_payment).toLocaleDateString('es-CO') : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'uso' && <UsagePanel rows={usage} />}

      {tab === 'cobrar' && (
        <div className="glass panel">
          <h2>Bares por cobrar ({overdue.length})</h2>
          {overdue.length === 0 ? (
            <p style={{ color: 'var(--muted)' }}>No hay bares vencidos. Todo al día.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Bar</th>
                  <th>Teléfono</th>
                  <th>Venció el</th>
                  <th>Días de atraso</th>
                </tr>
              </thead>
              <tbody>
                {overdue.map((b) => (
                  <tr key={b.id}>
                    <td>{b.name}</td>
                    <td>{b.phone || '—'}</td>
                    <td>{b.next_billing_date}</td>
                    <td style={{ color: 'var(--red)', fontWeight: 700 }}>{b.days_overdue} días</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'cobros' && <PaymentForm tenants={tenants} onDone={load} />}
      {tab === 'gastos' && <ExpenseForm onDone={load} />}
      {tab === 'socios' && <StaffForm onDone={load} />}
      {tab === 'vendedores' && <VendorsManager />}
    </div>
  )
}

function Stat({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div className="glass stat">
      <div className="label">{label}</div>
      <div className="value" style={{ color }}>
        {value}
      </div>
    </div>
  )
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, [string, string]> = {
    active: ['Activo', 'green'],
    past_due: ['Vencido', 'red'],
    canceled: ['Cancelado', 'amber'],
    trialing: ['En registro', 'amber'],
  }
  const [label, color] = map[status] ?? [status, 'amber']
  return <span className={`badge ${color}`}>{label}</span>
}

/** Editor inline del número de mesas de un bar (sin cambiar de plan). */
function MaxTablesCell({ tenant, onDone }: { tenant: AdminTenant; onDone: () => void }) {
  const [value, setValue] = useState(String(tenant.max_tables))
  const [msg, setMsg] = useState('')

  const save = async () => {
    setMsg('')
    try {
      const parsed = Number(value)
      if (!Number.isInteger(parsed) || parsed < tenant.included_tables) {
        setMsg(`Mínimo ${tenant.included_tables}`)
        return
      }
      await api(`/admin/tenants/${tenant.id}/`, {
        method: 'PATCH',
        body: JSON.stringify({ max_tables: parsed }),
      })
      setMsg('✓')
      onDone()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Error')
    }
  }

  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input
        type="number"
        min={tenant.included_tables}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        title={`Mesas incluidas en el plan: ${tenant.included_tables}`}
        style={{ width: 70 }}
      />
      <button
        className="btn ghost"
        style={{ width: 'auto', marginTop: 0, padding: '6px 10px' }}
        onClick={save}
      >
        Guardar
      </button>
      {msg && (
        <span style={{ fontSize: 12, color: msg === '✓' ? 'var(--green)' : 'var(--red)' }}>{msg}</span>
      )}
    </div>
  )
}

/** Badge del estado de acceso según la fecha límite de uso. */
function AccessBadge({ status, days }: { status: string; days: number | null }) {
  const map: Record<string, [string, string]> = {
    sin_fecha: ['Sin fecha', 'amber'],
    activo: ['Al día', 'green'],
    gracia: ['En gracia', 'amber'],
    vencido: ['Vencido', 'red'],
    cancelado: ['Cancelado', 'red'],
  }
  const [label, color] = map[status] ?? [status, 'amber']
  const detail =
    days !== null && (status === 'activo' || status === 'gracia' || status === 'vencido')
      ? ` (${Math.abs(days)}d)`
      : ''
  return (
    <span className={`badge ${color}`}>
      {label}
      {detail}
    </span>
  )
}

/** Badge del uso reciente (activo / bajo / inactivo). */
function UsageStatusBadge({ status }: { status: string }) {
  const map: Record<string, [string, string]> = {
    activo: ['Activo', 'green'],
    bajo: ['Bajo', 'amber'],
    inactivo: ['Inactivo', 'red'],
    sin_datos: ['Sin datos', 'amber'],
  }
  const [label, color] = map[status] ?? [status, 'amber']
  return <span className={`badge ${color}`}>{label}</span>
}

/**
 * Panel de uso diario por bar.
 *
 * Muestra una tabla comparativa (uso + cobro) y una gráfica de los últimos 14
 * días para el bar seleccionado. Es la señal real de si el negocio está usando
 * el sistema.
 */
function UsagePanel({ rows }: { rows: UsageRow[] }) {
  const [selected, setSelected] = useState<number | null>(null)

  if (rows.length === 0) {
    return (
      <div className="glass panel">
        <h2>Uso por bar</h2>
        <p style={{ color: 'var(--muted)' }}>
          Aún no hay datos de uso. La actividad se registra cuando la TV, el AutoDJ
          o los clientes usan el sistema.
        </p>
      </div>
    )
  }

  const current = rows.find((r) => r.id === selected) ?? rows[0]
  const maxSongs = Math.max(1, ...current.series.map((d) => d.songs_played))

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <div className="glass panel">
        <h2>Uso por bar (últimos 14 días)</h2>
        <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 12 }}>
          Actividad real registrada por día: días con uso, canciones reproducidas,
          peticiones de clientes y canciones generadas por el AutoDJ.
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr>
                <th>Bar</th>
                <th>Uso</th>
                <th>Días 7d</th>
                <th>Días 30d</th>
                <th>Canciones 7d</th>
                <th>Peticiones 7d</th>
                <th>AutoDJ 7d</th>
                <th>Mensual</th>
                <th>Pagado mes</th>
                <th>Últ. pago</th>
                <th>Últ. actividad</th>
                <th>Acceso</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.id}
                  onClick={() => setSelected(r.id)}
                  style={r.id === current.id ? { background: 'rgba(139,92,246,0.12)' } : undefined}
                >
                  <td>{r.name}</td>
                  <td>
                    <UsageStatusBadge status={r.usage_status} />
                  </td>
                  <td>{r.active_days_7d}</td>
                  <td>{r.active_days_30d}</td>
                  <td>{r.songs_played_7d}</td>
                  <td>{r.song_requests_7d}</td>
                  <td>{r.autodj_songs_7d}</td>
                  <td>{fmt(r.monthly_total)}</td>
                  <td>{fmt(r.paid_this_month)}</td>
                  <td>{r.last_payment ? new Date(r.last_payment).toLocaleDateString('es-CO') : '—'}</td>
                  <td>{r.last_active_date ?? '—'}</td>
                  <td>
                    <AccessBadge status={r.access_status} days={r.days_until_due} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="glass panel">
        <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Detalle diario · {current.name}</h2>
          <select value={current.id} onChange={(e) => setSelected(Number(e.target.value))}>
            {rows.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end', height: 120, marginTop: 16 }}>
          {current.series.map((d) => (
            <div
              key={d.date}
              style={{ flex: 1, textAlign: 'center' }}
              title={`${d.date}: ${d.songs_played} canciones, ${d.song_requests} peticiones`}
            >
              <div
                style={{
                  height: Math.max(4, Math.round((d.songs_played / maxSongs) * 90)),
                  background: d.active ? 'var(--purple)' : 'rgba(255,255,255,0.12)',
                  borderRadius: 4,
                }}
              />
              <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 4 }}>
                {d.date.slice(8)}
              </div>
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 16, marginTop: 12, fontSize: 12, color: 'var(--muted)' }}>
          <span>Días activos 7d: <b>{current.active_days_7d}</b></span>
          <span>Días activos 30d: <b>{current.active_days_30d}</b></span>
          <span>Canciones 30d: <b>{current.songs_played_30d}</b></span>
          <span>Promedio por día activo: <b>{current.avg_songs_per_active_day_30d}</b></span>
        </div>
      </div>
    </div>
  )
}

function Login({
  onLogin,
  vendorMode = false,
}: {
  onLogin: (data: LoginResponse) => void
  vendorMode?: boolean
}) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError('')
    try {
      const data = await api<LoginResponse>('/auth/login/', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      })
      const allowed = vendorMode
        ? data.role === 'vendedor'
        : data.role === 'superadmin' || data.role === 'socio' || data.role === 'vendedor'
      if (!allowed) {
        setError(
          vendorMode
            ? 'Esta cuenta no es de mercaderista.'
            : 'Esta cuenta no tiene acceso a este panel.',
        )
        return
      }
      onLogin(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al iniciar sesión')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="layout" style={{ maxWidth: 400, paddingTop: 60 }}>
      <form className="glass panel" onSubmit={submit}>
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
          <img src="/logo-solo.png" alt="MusicFlow" style={{ height: 72 }} />
        </div>
        <h1 style={{ fontSize: 20, marginBottom: 4, textAlign: 'center' }}>
          {vendorMode ? 'MusicFlow · Mercaderistas' : 'MusicFlow'}
        </h1>
        <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 16, textAlign: 'center' }}>
          {vendorMode
            ? 'Acceso de vendedores · consulta tus bares y tu comisión'
            : 'Acceso de administración y mercaderistas'}
        </p>
        <label>Email</label>
        <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required autoFocus />
        <label style={{ marginTop: 12 }}>Contraseña</label>
        <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" required />
        {error && <p className="msg err">{error}</p>}
        <button className="btn" style={{ width: '100%', marginTop: 16 }} disabled={loading}>
          {loading ? 'Ingresando…' : 'Ingresar'}
        </button>
      </form>
    </div>
  )
}

function PaymentForm({ tenants, onDone }: { tenants: AdminTenant[]; onDone: () => void }) {
  const [tenant, setTenant] = useState('')
  const [amount, setAmount] = useState('60000')
  const [method, setMethod] = useState('cash')
  const [period, setPeriod] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setMsg(null)
    try {
      await api('/admin/payments/', {
        method: 'POST',
        body: JSON.stringify({
          tenant: Number(tenant),
          amount: Number(amount),
          method,
          billing_period: period,
        }),
      })
      setMsg({ ok: true, text: '✓ Pago registrado y bar activado' })
      onDone()
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : 'Error' })
    }
  }

  return (
    <form className="glass panel" onSubmit={submit}>
      <h2>Registrar cobro</h2>
      <label>Bar</label>
      <select value={tenant} onChange={(e) => setTenant(e.target.value)} required>
        <option value="">Selecciona un bar…</option>
        {tenants.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>
      <div className="row" style={{ marginTop: 12 }}>
        <div>
          <label>Monto (COP)</label>
          <input value={amount} onChange={(e) => setAmount(e.target.value)} type="number" required />
        </div>
        <div>
          <label>Método</label>
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="cash">Efectivo</option>
            <option value="transfer">Transferencia</option>
          </select>
        </div>
        <div>
          <label>Período (mes)</label>
          <input value={period} onChange={(e) => setPeriod(e.target.value)} type="date" required />
        </div>
      </div>
      {msg && <p className={`msg ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</p>}
      <button className="btn" style={{ marginTop: 12 }}>
        Registrar cobro
      </button>
    </form>
  )
}

function ExpenseForm({ onDone }: { onDone: () => void }) {
  const [category, setCategory] = useState('hosting')
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState('')
  const [description, setDescription] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setMsg(null)
    try {
      await api('/admin/expenses/', {
        method: 'POST',
        body: JSON.stringify({ category, amount: Number(amount), date, description }),
      })
      setMsg({ ok: true, text: '✓ Gasto registrado' })
      onDone()
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : 'Error' })
    }
  }

  return (
    <form className="glass panel" onSubmit={submit}>
      <h2>Registrar gasto</h2>
      <div className="row">
        <div>
          <label>Categoría</label>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="hosting">Hosting / Infraestructura</option>
            <option value="marketing">Marketing</option>
            <option value="salaries">Salarios</option>
            <option value="software">Software</option>
            <option value="other">Otros</option>
          </select>
        </div>
        <div>
          <label>Monto (COP)</label>
          <input value={amount} onChange={(e) => setAmount(e.target.value)} type="number" required />
        </div>
        <div>
          <label>Fecha</label>
          <input value={date} onChange={(e) => setDate(e.target.value)} type="date" required />
        </div>
      </div>
      <label style={{ marginTop: 12 }}>Descripción</label>
      <input value={description} onChange={(e) => setDescription(e.target.value)} />
      {msg && <p className={`msg ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</p>}
      <button className="btn" style={{ marginTop: 12 }}>
        Registrar gasto
      </button>
    </form>
  )
}

function StaffForm({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [staff, setStaff] = useState<Staff[]>([])

  const loadStaff = async () => {
    try {
      setStaff(await api<Staff[]>('/admin/staff/list/'))
    } catch {
      setStaff([])
    }
  }

  useEffect(() => {
    void loadStaff()
  }, [])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setMsg(null)
    try {
      await api('/admin/staff/', {
        method: 'POST',
        body: JSON.stringify({ email, password, confirm_password: confirm }),
      })
      setMsg({ ok: true, text: `✓ Socio ${email} creado` })
      setEmail('')
      setPassword('')
      setConfirm('')
      void loadStaff()
      onDone()
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : 'Error' })
    }
  }

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <form className="glass panel" onSubmit={submit}>
        <h2>Crear socio</h2>
        <p style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 12 }}>
          El socio podrá activar bares y registrar cobros en efectivo. Se requiere tu
          contraseña de dueño para confirmar.
        </p>
        <label>Email del socio</label>
        <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required />
        <label style={{ marginTop: 12 }}>Contraseña del socio</label>
        <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" required />
        <label style={{ marginTop: 12 }}>Tu contraseña (verificación de dueño)</label>
        <input value={confirm} onChange={(e) => setConfirm(e.target.value)} type="password" required />
        {msg && <p className={`msg ${msg.ok ? 'ok' : 'err'}`}>{msg.text}</p>}
        <button className="btn" style={{ marginTop: 12 }}>
          Crear socio
        </button>
      </form>

      <div className="glass panel">
        <h2>Socios ({staff.length})</h2>
        {staff.length === 0 ? (
          <p style={{ color: 'var(--muted)' }}>No hay socios registrados todavía.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Email</th>
                <th>Estado</th>
                <th>Desde</th>
              </tr>
            </thead>
            <tbody>
              {staff.map((s) => (
                <tr key={s.id}>
                  <td>{s.email}</td>
                  <td>
                    <span className={`badge ${s.is_active ? 'green' : 'red'}`}>
                      {s.is_active ? 'Activo' : 'Inactivo'}
                    </span>
                  </td>
                  <td>{new Date(s.date_joined).toLocaleDateString('es-CO')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
