"""Registro y agregación del uso diario por bar.

El objetivo es doble:

1. Saber si un bar realmente está usando el sistema (TV, AutoDJ, canciones y
   peticiones), sin depender solo de que la suscripción diga "activo".
2. Darle al superadmin una vista diaria/comparativa por bar para detectar
   negocios inactivos o que siguen operando después de su fecha límite.

El registro se hace con eventos ligeros y, cuando aplica, con *throttle* para
no escribir en la base en cada latido de la TV.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import timedelta
import logging

from django.conf import settings
from django.core.cache import cache
from django.db import IntegrityError
from django.db.models import F
from django.utils import timezone

from apps.core.models import TenantUsageDaily

logger = logging.getLogger(__name__)

# Eventos que generan un "latido" y por cuánto tiempo se deduplican (segundos).
# Los eventos de canciones/peticiones no se deduplican: cuentan cada uno.
PING_THROTTLE_SECONDS = {
    "tv": 60,
    "dashboard": 300,
}


def record_tenant_usage(
    tenant,
    event: str,
    *,
    songs: int = 0,
    requests: int = 0,
    autodj: int = 0,
    throttle: int | None = None,
) -> None:
    """Registra actividad del bar en el día actual (hora de Bogotá).

    Args:
        tenant: instancia de ``Tenant``.
        event: nombre del evento (``tv``, ``dashboard``, ``autodj``, ``play``,
            ``request``...).
        songs: canciones reproducidas a sumar.
        requests: peticiones de clientes a sumar.
        autodj: canciones generadas por el AutoDJ a sumar.
        throttle: si se indica, ignora el evento si ya se registró uno igual
            para este bar dentro de esa ventana (segundos).
    """
    if tenant is None or tenant.pk is None:
        return

    now = timezone.now()
    day = timezone.localdate(now)

    throttle = throttle if throttle is not None else PING_THROTTLE_SECONDS.get(event)
    if throttle:
        cache_key = f"usage_ping:{tenant.pk}:{event}:{day.isoformat()}"
        if not cache.add(cache_key, 1, throttle):
            return

    counters = dict(
        tv_pings=F("tv_pings") + (1 if event == "tv" else 0),
        dashboard_pings=F("dashboard_pings") + (1 if event == "dashboard" else 0),
        songs_played=F("songs_played") + songs,
        song_requests=F("song_requests") + requests,
        autodj_songs=F("autodj_songs") + autodj,
        last_seen=now,
        last_event=event,
    )

    try:
        updated = TenantUsageDaily.objects.filter(tenant_id=tenant.pk, date=day).update(
            **counters
        )
        if updated:
            return

        try:
            TenantUsageDaily.objects.create(
                tenant_id=tenant.pk,
                date=day,
                first_seen=now,
                last_seen=now,
                tv_pings=1 if event == "tv" else 0,
                dashboard_pings=1 if event == "dashboard" else 0,
                songs_played=songs,
                song_requests=requests,
                autodj_songs=autodj,
                last_event=event,
            )
        except IntegrityError:
            # Otra petición creó la fila del día al mismo tiempo: reintenta el
            # incremento en vez de perder el evento.
            TenantUsageDaily.objects.filter(tenant_id=tenant.pk, date=day).update(
                **counters
            )
    except Exception:  # noqa: BLE001 - el tracking nunca debe tumbar la API
        logger.warning(
            "No se pudo registrar uso del tenant %s (evento=%s)",
            getattr(tenant, "slug", tenant.pk),
            event,
            exc_info=True,
        )


def tenant_access_payload(tenant) -> dict:
    """Datos de acceso/vencimiento que se exponen en las APIs públicas."""
    return {
        "subscription_status": tenant.subscription_status,
        "access_status": tenant.access_status,
        "blocked": tenant.access_blocked,
        "days_until_due": tenant.days_until_due,
        "next_billing_date": (
            tenant.next_billing_date.isoformat() if tenant.next_billing_date else None
        ),
        "grace_days": int(getattr(settings, "SUBSCRIPTION_GRACE_DAYS", 5)),
        "enforced": bool(getattr(settings, "ENFORCE_SUBSCRIPTION_EXPIRY", False)),
    }


def tenant_service_blocked(tenant) -> bool:
    """Indica si las funciones de servicio (AutoDJ, peticiones) están bloqueadas."""
    return bool(tenant.access_blocked)


def _usage_status(last_active, today) -> str:
    """Clasifica el uso reciente del bar."""
    if last_active is None:
        return "sin_datos"
    age = (today - last_active).days
    if age <= 1:
        return "activo"
    if age <= 7:
        return "bajo"
    return "inactivo"


def build_usage_overview(tenants, days: int = 14) -> list[dict]:
    """Arma el resumen de uso (serie diaria + agregados) para varios bares.

    Se usa en el panel del superadmin. Las consultas se agrupan para no hacer
    una consulta por bar.
    """
    days = max(1, min(int(days), 90))
    today = timezone.localdate()
    start = today - timedelta(days=days - 1)
    week_start = today - timedelta(days=6)
    month_start = today - timedelta(days=29)

    tenants = list(tenants)
    tenant_ids = [t.id for t in tenants]
    if not tenant_ids:
        return []

    rows = (
        TenantUsageDaily.objects.filter(tenant_id__in=tenant_ids, date__gte=start)
        .order_by("date")
    )
    by_tenant: dict[int, dict] = defaultdict(dict)
    for row in rows:
        by_tenant[row.tenant_id][row.date] = row

    # Última fecha con datos por bar (una sola consulta, DISTINCT ON de Postgres).
    last_rows = {
        row.tenant_id: row
        for row in TenantUsageDaily.objects.filter(tenant_id__in=tenant_ids)
        .order_by("tenant_id", "-date")
        .distinct("tenant_id")
    }

    overview: list[dict] = []
    for tenant in tenants:
        day_map = by_tenant.get(tenant.id, {})

        series = []
        for offset in range(days - 1, -1, -1):
            day = today - timedelta(days=offset)
            row = day_map.get(day)
            series.append(
                {
                    "date": day.isoformat(),
                    "active": bool(row and row.is_active_day),
                    "songs_played": row.songs_played if row else 0,
                    "song_requests": row.song_requests if row else 0,
                    "autodj_songs": row.autodj_songs if row else 0,
                    "tv_pings": row.tv_pings if row else 0,
                }
            )

        def _sum(field: str, since) -> int:
            return sum(
                getattr(row, field) for day, row in day_map.items() if day >= since
            )

        active_days_7 = sum(
            1
            for day, row in day_map.items()
            if day >= week_start and row.is_active_day
        )
        active_days_30 = sum(
            1
            for day, row in day_map.items()
            if day >= month_start and row.is_active_day
        )
        songs_30 = _sum("songs_played", month_start)
        last_row = last_rows.get(tenant.id)
        last_active = last_row.date if last_row is not None else None

        overview.append(
            {
                "id": tenant.id,
                "name": tenant.name,
                "slug": tenant.slug,
                "plan": tenant.plan,
                "subscription_status": tenant.subscription_status,
                "next_billing_date": (
                    tenant.next_billing_date.isoformat()
                    if tenant.next_billing_date
                    else None
                ),
                "access_status": tenant.access_status,
                "days_until_due": tenant.days_until_due,
                "last_active_date": last_active.isoformat() if last_active else None,
                "usage_status": _usage_status(last_active, today),
                "active_days_7d": active_days_7,
                "active_days_30d": active_days_30,
                "songs_played_7d": _sum("songs_played", week_start),
                "song_requests_7d": _sum("song_requests", week_start),
                "autodj_songs_7d": _sum("autodj_songs", week_start),
                "songs_played_30d": songs_30,
                "avg_songs_per_active_day_30d": round(
                    songs_30 / active_days_30, 1
                )
                if active_days_30
                else 0,
                "series": series,
            }
        )

    return overview
