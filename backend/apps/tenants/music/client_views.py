"""API pública para la vista del cliente (móvil).

Estos endpoints no requieren login: la seguridad se basa en el ``qr_hash``
(opaco) de la mesa, que actúa como token de sesión. El tenant se resuelve por
el ``slug`` del bar (incluido en la URL del QR) y las consultas se ejecutan
dentro del esquema de ese tenant usando ``schema_context``.
"""

import logging
import random
from datetime import timedelta
from functools import wraps

from django.conf import settings
from django.core.cache import cache
from django.utils import timezone
from django_tenants.utils import schema_context
from rest_framework import permissions, status
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.core.models import Tenant
from apps.core.usage import record_tenant_usage, tenant_access_payload, tenant_service_blocked
from apps.tenants.marketing.serializers import DisplayMessageSerializer
from apps.tenants.marketing.views import active_messages
from apps.tenants.music.events import emit_queue_updated, emit_request_created
from apps.tenants.music.models import PlaylistItem, QueueItem, SongRequest
from apps.tenants.music.serializers import (
    PlaylistItemSerializer,
    QueueItemSerializer,
    SongRequestSerializer,
)
from apps.tenants.music.utils import is_recently_played, recently_played_ids
from apps.tenants.music.yt_cache import cached_embeddable, cached_search
from apps.tenants.tables.models import Table

logger = logging.getLogger(__name__)

# Estados de la cola considerados activos (esperando o reproduciendo).
ACTIVE_STATUSES = ("approved", "playing")

# Duración aceptable para el AutoDJ: canciones normales, no compilaciones/mixes.
# Se descartan videos de más de 10 minutos (mosaicos, "1 hora de...", mixes) y
# menores de 90 segundos (shorts/intros). Así el bar siempre suena con canciones.
MIN_AUTODJ_DURATION = 90
MAX_AUTODJ_DURATION = 600

# Límites para canciones pedidas por clientes. Evita que un mix de 10 canciones
# o un video de horas monopolice la cola (y suele fallar al embeber).
MIN_REQUEST_DURATION = 45
MAX_REQUEST_DURATION = 900

# Títulos que casi siempre son compilaciones/mixes largos: se ocultan del
# buscador del cliente y se rechazan como petición.
BAD_REQUEST_TITLE_KEYWORDS = (
    "mega mix",
    "mix de ",
    "1 hora",
    "una hora",
    "nonstop",
    "non stop",
    "compilado",
    "recopilacion",
    "recopilación",
    "playlist",
    "8 horas",
    "10 horas",
)

# Presencia de la TV para que el panel sepa si debe reproducir en su pestaña.
TV_PRESENCE_KEY = "tv_present:{tenant_id}"
# La TV late cada 20s; 90s tolera latidos retrasados y permite que el panel
# tome el relevo rápido si la TV se cierra sin avisar.
TV_PRESENCE_TTL = 90  # segundos

# Videos que fallaron al reproducirse en esta TV/bar. Se excluyen del AutoDJ,
# del buscador y de las peticiones por unos días para no repetir el error.
BAD_VIDEO_KEY = "bad_video:{tenant_id}:{youtube_id}"
BAD_VIDEO_TTL = 3 * 24 * 3600  # 3 días
# Códigos de YouTube que indican un problema definitivo del video (no red).
BAD_VIDEO_ERROR_CODES = {2, 100, 101, 150}

# Variedad y rotación del AutoDJ: cuántas consultas se combinan por llamada y
# cuántas canciones distintas deben sonar antes de poder repetir una. Esto evita
# el bucle de 4-5 canciones cuando el pool de una sola búsqueda se agota.
AUTODJ_QUERIES_PER_CALL = getattr(settings, "AUTODJ_QUERIES_PER_CALL", 3)
AUTODJ_SEARCH_LIMIT = getattr(settings, "AUTODJ_SEARCH_LIMIT", 25)
AUTODJ_REPEAT_HOURS = getattr(settings, "AUTODJ_REPEAT_HOURS", 3)
AUTODJ_MIN_ROTATION = getattr(settings, "AUTODJ_MIN_ROTATION", 40)

# Consultas de búsqueda por género para el AutoDJ. Cada género tiene la consulta
# general + artistas representativos: los resultados genéricos traen sobre todo
# compilaciones, mientras que las búsquedas por artista devuelven canciones
# individuales (que es lo que queremos reproducir).
GENRE_QUERIES: dict[str, list[str]] = {
    "vallenato": ["vallenatos exitos", "diomedes diaz", "jorge celedon", "silvestre dangond", "los diablitos"],
    "reggaeton": ["reggaeton exitos", "bad bunny", "karol g", "feid", "j balvin"],
    "salsa": ["salsa exitos", "marc anthony", "grupo niche", "hector lavoe", "ruben blades"],
    "cumbia": ["cumbias exitos", "los angeles azules", "sonora dinamita", "rodolfo aicardi", "gilda"],
    "ranchera": ["rancheras exitos", "vicente fernandez", "juan gabriel", "pedro infante", "alejandro fernandez"],
    "pop_latino": ["pop latino exitos", "shakira", "ricky martin", "carlos vives", "juanes"],
    "rock_espanol": ["rock en español exitos", "soda stereo", "mana", "enrique bunbury", "caifanes"],
    "electronica": ["electronica exitos", "avicii", "david guetta", "calvin harris", "tiesto"],
    "crossover": ["exitos musica variada", "canciones populares"],
    "popular": ["musica popular colombiana exitos", "paola jara", "arelys henao", "jhonny rivera", "pipe bueno"],
    "banda": ["banda exitos", "calibre 50", "la arrolladora", "julion alvarez", "gerardo ortiz"],
    "nortena": ["nortenas exitos", "los tigres del norte", "intocable", "ramon ayala", "pesado"],
    "bachata": ["bachata exitos", "romeo santos", "aventura", "prince royce", "frank reyes"],
    "merengue": ["merengue exitos", "elvis crespo", "olga tanon", "juan luis guerra", "sergio vargas"],
    "tropical": ["musica tropical exitos", "grupo niche", "los angeles azules", "pastor lopez", "joe arroyo"],
    "champeta": ["champeta exitos", "el afinaito", "kevin flores", "twister el rey", "zaider"],
    "corridos": ["corridos tumbados exitos", "peso pluma", "natanael cano", "grupo firme", "junior h"],
}

# Palabras clave por género para filtrar resultados de YouTube y asegurar que la
# canción elegida por el AutoDJ sea realmente del género del bar (evita que se
# cuele un reguetón en un bar de vallenato).
GENRE_KEYWORDS = {
    "vallenato": ["vallenato", "vallenata", "vallenatos", "acordeon", "diomedes", "silvestre", "poncho zuleta", "binomio", "combinacion vallenata", "rafa perez", "martin elias", "jorge celedon", "ivan villazon", "felipe pelaez", "diablitos", "codiscos", "nelson velasquez", "jean carlos", "hebert vargas", "los inquietos", "peter manjarres", "el gran combo"],
    "reggaeton": ["reggaeton", "reggaetón", "regueton", "reguetón", "bad bunny", "ozuna", "karol g", "j balvin", "maluma", "feid", "wisin", "daddy yankee", "anuel", "raw alejandro", "sech", "myke towers", "farruko", "nicki nicole", "mora", "jhay"],
    "salsa": ["salsa", "marc anthony", "hector lavoe", "gilberto santa rosa", "grupo niche", "celia cruz", "willie colon", "oscar de leon", "la sonora", "joe arroyo", "fruko", "fania", "reuben blades", "ruben blades", "eddie santiago", "frankie ruiz", "tito nieves", "jerry rivera", "victor manuelle", "el gran combo de puerto rico"],
    "cumbia": ["cumbia", "cumbias", "los angeles azules", "tropical", "anlfo", "sonora dinamita", "gilda", "chichi peralta", "pastor lopez", "rodolfo aicardi"],
    "ranchera": ["ranchera", "rancheras", "mariachi", "vicente fernandez", "alejandro fernandez", "pedro infante", "jose alfredo jimenez", "ana gabriel", "juan gabriel", "pepe aguilar", "christian nodal", "julion alvarez"],
    "pop_latino": ["pop latino", "balada", "romantica", "romántica", "shakira", "ricky martin", "luis miguel", "camilo", "sebastian yatra", "manuel turizo", "morat", "reik", "cnco", "mau y ricky", "danny ocean", "carlos vives", "juanes"],
    "rock_espanol": ["rock en español", "rock", "soda stereo", "mana", "maná", "heroes del silencio", "enrique bunbury", "caifanes", "zoe", "cafe tacvba", "la oreja", "hombres g", "enanitos verdes", "jaguares", "juanes"],
    "electronica": ["electronica", "electrónica", "house", "techno", "edm", "dj", "remix", "avicii", "david guetta", "calvin harris", "tiesto", "martin garrix", "marshmello", "alan walker"],
    "popular": ["musica popular", "música popular", "popular colombiana", "paola jara", "arelys henao", "jhonny rivera", "jessica ussher", "pipe bueno", "jhon alex", "alzate", "pasabordo", "charrasqueado", "francy"],
    "banda": ["banda", "banda sinaloense", "banda ms", "calibre 50", "la arrolladora", "julion alvarez", "bebeto", "gerardo ortiz", "banda el recodo", "banda tierra sagrada"],
    "nortena": ["norteña", "nortena", "norteño", "norteno", "los tigres del norte", "intocable", "ramon ayala", "pesado", "cadetes de linares", "los invasores de nuevo leon"],
    "bachata": ["bachata", "romeo santos", "aventura", "prince royce", "frank reyes", "zacarias ferreira", "anthony santos", "raulin rodriguez", "elvis martinez", "luis vargas"],
    "merengue": ["merengue", "elvis crespo", "olga tanon", "juan luis guerra", "sergio vargas", "los hermanos rosario", "eddy herrera", "toño rosario", "grupo mania", "la makina"],
    "tropical": ["tropical", "salsa", "cumbia", "merengue", "orquesta", "joe arroyo", "grupo niche", "los angeles azules", "sonora dinamita", "pastor lopez"],
    "champeta": ["champeta", "el afinaito", "kevin flores", "twister el rey", "mister black", "zaider", "el sayayin", "criss y ronny", "michel", "papoman"],
    "corridos": ["corrido", "corridos", "corridos tumbados", "peso pluma", "natanael cano", "junior h", "fuerza regida", "frontera", "javier rosas", "grupo firme", "luis r conriquez"],
    "crossover": [],
}


def _is_normal_song(result: dict) -> bool:
    """Indica si un resultado es una canción normal (duración razonable).

    Los resultados sin duración confiable (``duration_seconds <= 0``) se
    descartan para no arriesgar un mix de horas.
    """
    duration = result.get("duration_seconds", 0) or 0
    return MIN_AUTODJ_DURATION <= duration <= MAX_AUTODJ_DURATION


def _matches_genre(result: dict, genre: str) -> bool:
    """Indica si el resultado coincide con el género del bar (por palabras clave).

    Si no hay palabras clave definidas (crossover) se acepta cualquier resultado.
    """
    keywords = GENRE_KEYWORDS.get(genre, [])
    if not keywords:
        return True
    haystack = f"{result.get('title', '')} {result.get('artist', '')}".lower()
    return any(k in haystack for k in keywords)


def _requestable_error(title: str, duration: int) -> str | None:
    """Valida una canción pedida por un cliente.

    Devuelve un mensaje de error legible o ``None`` si se puede pedir. Se
    rechazan mixes/compilaciones largas y duraciones fuera de rango; las
    canciones sin duración (0) se permiten para no bloquear catálogos viejos
    (la TV ya no corta por duración, espera al final real del video).
    """
    title_l = (title or "").lower()
    if any(keyword in title_l for keyword in BAD_REQUEST_TITLE_KEYWORDS):
        return (
            "Esa canción parece un mix/compilación larga. "
            "Pide una canción individual, por favor."
        )
    if duration and (
        duration < MIN_REQUEST_DURATION or duration > MAX_REQUEST_DURATION
    ):
        return (
            f"La canción debe durar entre {MIN_REQUEST_DURATION} segundos "
            f"y {MAX_REQUEST_DURATION // 60} minutos."
        )
    return None


def _is_requestable_result(result: dict) -> bool:
    """Filtra resultados de YouTube aptos para pedir desde la mesa.

    Exige duración conocida y razonable, y descarta mixes/compilaciones por
    título. Así el cliente no puede pedir videos que suelen fallar o durar
    horas.
    """
    duration = result.get("duration_seconds", 0) or 0
    if duration <= 0:
        return False
    if duration < MIN_REQUEST_DURATION or duration > MAX_REQUEST_DURATION:
        return False
    return _requestable_error(result.get("title", ""), duration) is None


def _is_bad_video(tenant, youtube_id: str) -> bool:
    """Indica si un video falló recientemente al reproducirse en este bar."""
    return (
        cache.get(
            BAD_VIDEO_KEY.format(tenant_id=tenant.pk, youtube_id=youtube_id)
        )
        is not None
    )


def _first_good_local_item(tenant, recent_ids):
    """Elige una canción del catálogo local evitando videos rotos y repetidos.

    Se usa como respaldo cuando YouTube no responde (circuito abierto/sin red)
    para que la música no se detenga. Prioriza las aprobadas para AutoDJ.
    """
    candidates = (
        PlaylistItem.objects.exclude(youtube_id__in=recent_ids)
        .order_by("-autodj_approved", "-play_count")[:80]
    )
    fallback = None
    for item in candidates:
        if _is_bad_video(tenant, item.youtube_id):
            continue
        if fallback is None:
            fallback = item
        if item.autodj_approved:
            return item
    return fallback


def _autodj_queries(tenant) -> list[str]:
    """Consultas de búsqueda del AutoDJ según el género del bar.

    Si el género es ``custom`` se usa el texto libre ``custom_genre`` del dueño.
    """
    if tenant.genre == Tenant.Genre.CUSTOM:
        custom = (tenant.custom_genre or "").strip()
        if custom:
            return [custom]
    return GENRE_QUERIES.get(tenant.genre, GENRE_QUERIES["crossover"])


def _last_played_youtube_ids(limit: int) -> set[str]:
    """IDs de las últimas ``limit`` canciones que sonaron (para rotación)."""
    ids = (
        QueueItem.objects.filter(
            status__in=(QueueItem.Status.PLAYING, QueueItem.Status.PLAYED)
        )
        .order_by("-created_at")
        .values_list("playlist_item__youtube_id", flat=True)[:limit]
    )
    return set(ids)


def _filter_candidates(candidates: list[dict], excluded: set[str]) -> list[dict]:
    """Filtra candidatos normales que no estén en el conjunto excluido."""
    return [
        result
        for result in candidates
        if _is_normal_song(result) and result["youtube_id"] not in excluded
    ]


def _collect_autodj_candidates(tenant) -> list[dict]:
    """Reúne candidatos de varias búsquedas del género (sin duplicados).

    Se eligen solo algunas consultas por llamada (rotando) para que a lo largo
    de la noche el AutoDJ descubra canciones distintas en vez de quedarse con el
    mismo top de una única búsqueda.
    """
    queries = _autodj_queries(tenant)
    if not queries:
        return []

    count = max(1, min(AUTODJ_QUERIES_PER_CALL, len(queries)))
    chosen = random.sample(queries, count) if count < len(queries) else queries

    results: list[dict] = []
    seen: set[str] = set()
    for query in chosen:
        for result in cached_search(query, limit=AUTODJ_SEARCH_LIMIT):
            youtube_id = result.get("youtube_id")
            if not youtube_id or youtube_id in seen:
                continue
            seen.add(youtube_id)
            if _is_bad_video(tenant, youtube_id):
                continue
            results.append(result)
    return results


def _pick_autodj_candidate(tenant, candidates: list[dict]) -> dict | None:
    """Elige una canción respetando el género y evitando repetir recientemente.

    Reglas (de más estricta a más permisiva, para no dejar el bar en silencio):
    1. Excluye lo sonado en la ventana de repetición + la rotación mínima.
    2. Si no alcanza, relaja la rotación mínima pero mantiene la ventana.
    3. Si aún no alcanza, reduce la ventana a 2 horas.
    4. Último recurso: permite repetir, pero nunca la misma canción inmediata.
    """
    recently = recently_played_ids(hours=AUTODJ_REPEAT_HOURS)
    excluded = recently | _last_played_youtube_ids(AUTODJ_MIN_ROTATION)
    pool = _filter_candidates(candidates, excluded)

    if not pool:
        pool = _filter_candidates(candidates, recently)

    if not pool:
        pool = _filter_candidates(candidates, recently_played_ids(hours=2))

    if not pool:
        pool = _filter_candidates(candidates, _last_played_youtube_ids(1))

    if not pool:
        return None

    # El estilo del bar manda: si no es variado ni personalizado, solo se
    # aceptan canciones que coincidan con las palabras clave del género. El
    # fallback final existe únicamente para evitar silencios.
    if tenant.genre not in (Tenant.Genre.CROSSOVER, Tenant.Genre.CUSTOM):
        genre_pool = [r for r in pool if _matches_genre(r, tenant.genre)]
        if genre_pool:
            pool = genre_pool

    random.shuffle(pool)
    for candidate in pool[:6]:
        if cached_embeddable(candidate["youtube_id"]):
            return candidate
    return None


def seed_catalog_by_genre(tenant, limit: int = 20) -> int:
    """Siembra el catálogo del tenant con canciones populares de su género.

    Best-effort: si la búsqueda en YouTube falla o no hay resultados válidos,
    devuelve 0 y no lanza excepción (el bar arranca igual, con catálogo vacío).
    Se ejecuta dentro del esquema del tenant porque ``PlaylistItem`` es un
    modelo por-tenant.
    """
    queries = _autodj_queries(tenant)
    if not queries:
        return 0

    created = 0
    seen: set[str] = set()
    with schema_context(tenant.schema_name):
        for query in queries:
            if created >= limit:
                break
            for r in cached_search(query, limit=25):
                if created >= limit:
                    break
                youtube_id = r["youtube_id"]
                if youtube_id in seen:
                    continue
                seen.add(youtube_id)
                if not _is_normal_song(r):
                    continue
                _, was_created = PlaylistItem.objects.get_or_create(
                    youtube_id=youtube_id,
                    defaults={
                        "title": r["title"],
                        "artist": r["artist"],
                        "thumbnail_url": r["thumbnail_url"],
                        "duration_seconds": r.get("duration_seconds", 0) or 0,
                        "autodj_approved": True,
                    },
                )
                if was_created:
                    created += 1
    return created


def _tv_snapshot(tenant) -> dict:
    """Construye el snapshot de la vista TV (cola, reproducción y mensajes)."""
    playing = QueueItem.objects.filter(status=QueueItem.Status.PLAYING).first()
    queue = QueueItem.objects.filter(status__in=ACTIVE_STATUSES).order_by("position")
    messages = active_messages()
    return {
        "bar_name": tenant.name,
        "playing": QueueItemSerializer(playing).data if playing else None,
        "queue": QueueItemSerializer(queue, many=True).data,
        "messages": DisplayMessageSerializer(messages, many=True).data,
    }


class ClientSearchView(APIView):
    """Busca videos en YouTube (Innertube) para el buscador del cliente.

    No requiere login ni tenant: la búsqueda es global sobre YouTube. Los
    resultados se cachean (ver ``yt_cache``) para reducir llamadas a YouTube.
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def get(self, request):
        """Devuelve resultados de YouTube para la consulta ``q``, con caché.

        Solo se devuelven canciones individuales con duración razonable; los
        mixes/compilaciones largas se ocultan para evitar errores y monopolio
        de la cola.
        """
        query = request.query_params.get("q", "").strip()
        if not query:
            return Response([])

        slug = request.query_params.get("slug", "").strip()
        tenant = Tenant.objects.filter(slug=slug).first() if slug else None

        results = cached_search(query)
        filtered = [r for r in results if _is_requestable_result(r)]
        if tenant is not None:
            filtered = [
                r
                for r in filtered
                if not _is_bad_video(tenant, r.get("youtube_id", ""))
            ]
        return Response(filtered)


class ClientTableDetailView(APIView):
    """Devuelve todo lo que la vista del cliente necesita para una mesa.

    Incluye el nombre del bar, número de mesa, canción actual, cola y catálogo.
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def get(self, request, slug, qr_hash):
        """Resuelve la mesa por slug + qr_hash y arma el snapshot inicial."""
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        with schema_context(tenant.schema_name):
            try:
                table = Table.objects.get(qr_hash=qr_hash)
            except Table.DoesNotExist:
                return Response({"detail": "Mesa no encontrada."}, status=status.HTTP_404_NOT_FOUND)

            if not table.is_active:
                return Response({"detail": "Esta mesa no está activa."}, status=status.HTTP_403_FORBIDDEN)

            record_tenant_usage(tenant, "tv", throttle=120)

            playing = QueueItem.objects.filter(status=QueueItem.Status.PLAYING).first()
            queue = QueueItem.objects.filter(status__in=ACTIVE_STATUSES).order_by("position")
            catalog = PlaylistItem.objects.all().order_by("title")
            messages = active_messages()

            return Response(
                {
                    "bar_name": tenant.name,
                    "bar_slug": tenant.slug,
                    "table_number": table.number,
                    "requests_limit": tenant.requests_per_hour_limit,
                    "access": tenant_access_payload(tenant),
                    "playing": QueueItemSerializer(playing).data if playing else None,
                    "queue": QueueItemSerializer(queue, many=True).data,
                    "catalog": PlaylistItemSerializer(catalog, many=True).data,
                    "messages": DisplayMessageSerializer(messages, many=True).data,
                }
            )


class ClientRequestView(APIView):
    """Crea una petición de canción desde la mesa del cliente.

    Valida el límite de peticiones por hora por mesa configurado en el tenant.
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def post(self, request, slug):
        """Registra la petición pendiente para que el dueño la apruebe."""
        qr_hash = request.data.get("qr_hash")
        youtube_id = request.data.get("youtube_id")

        if not qr_hash or not youtube_id:
            return Response(
                {"detail": "Se requieren qr_hash y youtube_id."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        with schema_context(tenant.schema_name):
            if tenant_service_blocked(tenant):
                return Response(
                    {
                        "detail": "El servicio del bar está suspendido por falta de pago.",
                        "access": tenant_access_payload(tenant),
                    },
                    status=status.HTTP_402_PAYMENT_REQUIRED,
                )

            if _is_bad_video(tenant, youtube_id):
                return Response(
                    {
                        "detail": (
                            "Esa canción está presentando problemas de reproducción. "
                            "Elige otra, por favor."
                        )
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

            try:
                table = Table.objects.get(qr_hash=qr_hash)
            except Table.DoesNotExist:
                return Response({"detail": "Mesa no encontrada."}, status=status.HTTP_404_NOT_FOUND)

            title = str(request.data.get("title", "") or "")
            try:
                duration = int(request.data.get("duration_seconds") or 0)
            except (TypeError, ValueError):
                duration = 0

            request_error = _requestable_error(title, duration)
            if request_error:
                return Response(
                    {"detail": request_error},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            try:
                playlist_item, _ = PlaylistItem.objects.get_or_create(
                    youtube_id=youtube_id,
                    defaults={
                        "title": title,
                        "artist": request.data.get("artist", ""),
                        "duration_seconds": duration,
                        "thumbnail_url": request.data.get(
                            "thumbnail_url",
                            f"https://i.ytimg.com/vi/{youtube_id}/hqdefault.jpg",
                        ),
                    },
                )
                # Completa la duración si el catálogo la tenía en cero.
                if not playlist_item.duration_seconds and duration:
                    playlist_item.duration_seconds = duration
                    playlist_item.save(update_fields=["duration_seconds"])
            except Exception:
                logger.warning("No se pudo registrar la canción pedida por QR", exc_info=True)
                return Response(
                    {"detail": "No se pudo registrar la canción."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            # No repetir canciones: si ya sonó en las últimas 2 horas, se rechaza.
            if is_recently_played(youtube_id):
                return Response(
                    {
                        "detail": (
                            "Esta canción ya sonó hace poco. "
                            "Intenta de nuevo en un rato."
                        )
                    },
                    status=status.HTTP_429_TOO_MANY_REQUESTS,
                )

            # Límite de peticiones por hora por mesa.
            one_hour_ago = timezone.now() - timedelta(hours=1)
            recent = SongRequest.objects.filter(
                table=table, requested_at__gte=one_hour_ago
            ).count()
            if recent >= tenant.requests_per_hour_limit:
                return Response(
                    {
                        "detail": (
                            f"Límite de {tenant.requests_per_hour_limit} "
                            "canciones por hora alcanzado."
                        )
                    },
                    status=status.HTTP_429_TOO_MANY_REQUESTS,
                )

            song_request = SongRequest.objects.create(
                table=table, playlist_item=playlist_item
            )
            record_tenant_usage(tenant, "request", requests=1)
            emit_request_created(slug)
            return Response(
                SongRequestSerializer(song_request).data, status=status.HTTP_201_CREATED
            )


class ClientTVView(APIView):
    """Snapshot para la vista TV (pantalla del bar).

    Devuelve la cola activa, la canción en reproducción y los mensajes en
    pantalla. Público por slug (la TV del bar no requiere login en el demo).
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def get(self, request, slug):
        """Devuelve cola, reproducción actual y mensajes para la TV."""
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        with schema_context(tenant.schema_name):
            record_tenant_usage(tenant, "tv", throttle=60)

            # Presencia de la TV real (no del reproductor embebido en el panel).
            # El panel la consulta para no duplicar audio cuando hay TV.
            if request.query_params.get("panel") != "1":
                cache.set(
                    TV_PRESENCE_KEY.format(tenant_id=tenant.pk),
                    request.query_params.get("sid") or timezone.now().timestamp(),
                    timeout=TV_PRESENCE_TTL,
                )

            playing = QueueItem.objects.filter(status=QueueItem.Status.PLAYING).first()
            queue = QueueItem.objects.filter(status__in=ACTIVE_STATUSES).order_by("position")
            messages = active_messages()

            return Response(
                {
                    "bar_name": tenant.name,
                    "access": tenant_access_payload(tenant),
                    "playing": QueueItemSerializer(playing).data if playing else None,
                    "queue": QueueItemSerializer(queue, many=True).data,
                    "messages": DisplayMessageSerializer(messages, many=True).data,
                }
            )


class ClientTVPresenceView(APIView):
    """Indica si hay una TV real conectada para este bar.

    El panel del dueño lo usa para decidir si reproduce la música en su propia
    pestaña (cuando no hay TV) o si deja que la TV lo haga (evita audio doble).
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def get(self, request, slug):
        """Devuelve ``tv_present`` según el último latido de la TV."""
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        present = cache.get(TV_PRESENCE_KEY.format(tenant_id=tenant.pk)) is not None
        return Response({"tv_present": present})


class ClientTVClosedView(APIView):
    """Marca que la TV se cerró (beacon del navegador) para liberar el panel."""

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def post(self, request, slug):
        """Elimina la presencia de la TV, solo si es la misma sesión.

        El ``sid`` evita que el cierre de una pestaña vieja borre la presencia
        de una TV nueva que se abrió después.
        """
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        key = TV_PRESENCE_KEY.format(tenant_id=tenant.pk)
        sid = request.query_params.get("sid")
        current = cache.get(key)
        if sid and current is not None and str(current) != sid:
            return Response({"ok": True, "stale": True})

        cache.delete(key)
        return Response({"ok": True})


class ClientVideoErrorView(APIView):
    """La TV reporta un video que no pudo reproducir.

    Marca el ítem como reproducido y excluye el video temporalmente del AutoDJ,
    del buscador y de las peticiones para no repetir el mismo error.
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def post(self, request, slug, pk):
        """Marca el ítem como reproducido y (si aplica) bloquea el video."""
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        try:
            code = int(request.query_params.get("code") or request.data.get("code") or 0)
        except (TypeError, ValueError):
            code = 0

        with schema_context(tenant.schema_name):
            try:
                item = QueueItem.objects.select_related("playlist_item").get(pk=pk)
            except QueueItem.DoesNotExist:
                return Response(
                    {"detail": "Ítem no encontrado."},
                    status=status.HTTP_404_NOT_FOUND,
                )

            item.status = QueueItem.Status.PLAYED
            item.played_at = timezone.now()
            item.save(update_fields=["status", "played_at"])

            youtube_id = item.playlist_item.youtube_id
            blacklisted = code == 0 or code in BAD_VIDEO_ERROR_CODES
            if blacklisted and youtube_id:
                cache.set(
                    BAD_VIDEO_KEY.format(tenant_id=tenant.pk, youtube_id=youtube_id),
                    1,
                    timeout=BAD_VIDEO_TTL,
                )

            emit_queue_updated(slug, _tv_snapshot(tenant))
            return Response({"ok": True, "blacklisted": blacklisted})


def _autodj_single_flight(view_method):
    """Evita que dos TVs/pestañas generen AutoDJ al mismo tiempo.

    Si ya hay una generación en curso para el bar, la segunda llamada devuelve
    el snapshot actual; la primera emitirá la canción nueva por WebSocket.
    """

    @wraps(view_method)
    def wrapper(self, request, slug, *args, **kwargs):
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return view_method(self, request, slug, *args, **kwargs)

        lock_key = f"autodj_lock:{tenant.pk}"
        if not cache.add(lock_key, 1, timeout=120):
            with schema_context(tenant.schema_name):
                return Response(_tv_snapshot(tenant))

        try:
            return view_method(self, request, slug, *args, **kwargs)
        finally:
            cache.delete(lock_key)

    return wrapper


class ClientAutoDJView(APIView):
    """AutoDJ: cuando la cola queda vacía, genera una canción coherente.

    Busca en varias consultas del género del bar (o del género personalizado)
    y elige una canción que no haya sonado recientemente. Mantiene una rotación
    mínima para no repetir el mismo puñado de canciones durante la noche; si
    YouTube no responde, cae al catálogo local sembrado por género.
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    @_autodj_single_flight
    def post(self, request, slug):
        """Genera y reproduce una canción similar si la cola está vacía."""
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        with schema_context(tenant.schema_name):
            # Fecha límite de uso: si el bar está vencido (y la política de
            # cobro está activa), el AutoDJ deja de generar música nueva.
            if tenant_service_blocked(tenant):
                return Response(
                    {
                        "detail": "El servicio está suspendido por falta de pago.",
                        "access": tenant_access_payload(tenant),
                        **_tv_snapshot(tenant),
                    },
                    status=status.HTTP_402_PAYMENT_REQUIRED,
                )

            if not tenant.autodj_enabled:
                return Response(_tv_snapshot(tenant))

            # Si hay canciones en espera (approved), la cola sigue viva: no
            # generamos nada. La TV se encargará de reproducirlas.
            if QueueItem.objects.filter(status=QueueItem.Status.APPROVED).exists():
                return Response(_tv_snapshot(tenant))

            # Marca cualquier canción "sonando" residual como reproducida para
            # evitar duplicados de estado (fin de cola).
            QueueItem.objects.filter(status=QueueItem.Status.PLAYING).update(
                status=QueueItem.Status.PLAYED, played_at=timezone.now()
            )

            # Reúne candidatos de varias búsquedas del género (o del género
            # personalizado) y elige evitando repetir canciones recientes.
            candidates = _collect_autodj_candidates(tenant)
            pick = _pick_autodj_candidate(tenant, candidates)

            # Respaldo: si no hubo candidatos, prueba búsquedas genéricas. El
            # filtro de género se sigue aplicando dentro del selector.
            if pick is None:
                fallback_results: list[dict] = []
                for fallback_query in ("exitos del momento", "canciones populares 2025"):
                    fallback_results.extend(
                        cached_search(fallback_query, limit=AUTODJ_SEARCH_LIMIT)
                    )
                pick = _pick_autodj_candidate(tenant, fallback_results)

            playlist_item = None
            if pick is not None:
                playlist_item, _ = PlaylistItem.objects.get_or_create(
                    youtube_id=pick["youtube_id"],
                    defaults={
                        "title": pick["title"],
                        "artist": pick["artist"],
                        "duration_seconds": pick.get("duration_seconds", 0) or 0,
                        "thumbnail_url": pick["thumbnail_url"],
                    },
                )
                # Si la canción ya existía pero sin duración (creada por una
                # petición del cliente que no traía duración), la completamos
                # ahora para que la TV corte exactamente cuando termina.
                if not playlist_item.duration_seconds and (pick.get("duration_seconds") or 0):
                    playlist_item.duration_seconds = pick["duration_seconds"]
                    playlist_item.save(update_fields=["duration_seconds"])
            else:
                # Respaldo: YouTube no dio nada (bloqueo/limitación/sin
                # resultados). Reproducimos del catálogo local del bar —que se
                # siembra por género— para que la música NUNCA se detenga.
                playlist_item = _first_good_local_item(
                    tenant, recently_played_ids(hours=AUTODJ_REPEAT_HOURS)
                )
                if playlist_item is None:
                    # Catálogo local pequeño: relaja la ventana a 2 horas.
                    playlist_item = _first_good_local_item(
                        tenant, recently_played_ids(hours=2)
                    )
                if playlist_item is None:
                    return Response(_tv_snapshot(tenant))

            QueueItem.objects.create(
                playlist_item=playlist_item,
                requested_by="AutoDJ",
                status=QueueItem.Status.PLAYING,
                position=1,
                estimated_wait_seconds=0,
                started_at=timezone.now(),
            )
            playlist_item.play_count += 1
            playlist_item.save(update_fields=["play_count"])
            record_tenant_usage(tenant, "autodj", songs=1, autodj=1)

            emit_queue_updated(slug, _tv_snapshot(tenant))
            return Response(_tv_snapshot(tenant))


class ClientPlayingView(APIView):
    """Marca una canción como "reproduciendo" (avance de la cola).

    Al marcar una nueva canción, la anterior pasa automáticamente a "reproducida"
    y se recalculan posiciones y tiempos estimados de las restantes.
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def post(self, request, slug, pk):
        """Avanza la cola: marca ``pk`` como reproduciendo."""
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        with schema_context(tenant.schema_name):
            # La canción que estaba sonando pasa a "reproducida".
            QueueItem.objects.filter(status=QueueItem.Status.PLAYING).update(
                status=QueueItem.Status.PLAYED, played_at=timezone.now()
            )

            try:
                item = QueueItem.objects.get(pk=pk)
            except QueueItem.DoesNotExist:
                return Response({"detail": "Ítem no encontrado."}, status=status.HTTP_404_NOT_FOUND)

            item.status = QueueItem.Status.PLAYING
            item.position = 1  # la que suena es siempre la primera
            item.estimated_wait_seconds = 0
            item.started_at = timezone.now()
            item.save(update_fields=["status", "position", "estimated_wait_seconds", "started_at"])

            item.playlist_item.play_count += 1
            item.playlist_item.save(update_fields=["play_count"])
            record_tenant_usage(tenant, "play", songs=1)

            # Recalcula posiciones (2, 3, 4...) y tiempos de espera de las
            # aprobadas restantes. La posición 1 es la canción que suena.
            remaining = list(
                QueueItem.objects.filter(status=QueueItem.Status.APPROVED).order_by("position")
            )
            for idx, q in enumerate(remaining, start=2):
                q.position = idx
                q.estimated_wait_seconds = sum(
                    q2.playlist_item.duration_seconds or 180 for q2 in remaining[: idx - 1]
                )
                q.save(update_fields=["position", "estimated_wait_seconds"])

            emit_queue_updated(slug, _tv_snapshot(tenant))
            return Response(QueueItemSerializer(item).data)


class ClientMarkPlayedView(APIView):
    """Marca una canción como "reproducida" (fin de la cola).

    La TV llama a este endpoint cuando termina la última canción y no hay una
    siguiente. Así el backend deja la cola vacía y el AutoDJ puede continuar.
    """

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def post(self, request, slug, pk):
        """Marca ``pk`` como reproducida."""
        try:
            tenant = Tenant.objects.get(slug=slug)
        except Tenant.DoesNotExist:
            return Response({"detail": "Bar no encontrado."}, status=status.HTTP_404_NOT_FOUND)

        with schema_context(tenant.schema_name):
            try:
                item = QueueItem.objects.get(pk=pk)
            except QueueItem.DoesNotExist:
                return Response({"detail": "Ítem no encontrado."}, status=status.HTTP_404_NOT_FOUND)

            item.status = QueueItem.Status.PLAYED
            item.played_at = timezone.now()
            item.save(update_fields=["status", "played_at"])

            emit_queue_updated(slug, _tv_snapshot(tenant))
            return Response(QueueItemSerializer(item).data)
