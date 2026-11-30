"""Modelos core del multi-tenant: ``Tenant`` y ``Domain``.

- ``Tenant`` representa cada bar/restaurante y dispara la creación de su propio
  esquema de base de datos.
- ``Domain`` relaciona un subdominio (ej. ``bar-el-faro.musicflow.com``) con su
  tenant para que el middleware de django-tenants resuelva el tenant correcto.
"""

from django.conf import settings
from django.db import models
from django.utils import timezone
from django_tenants.models import DomainMixin, TenantMixin


class Tenant(TenantMixin):
    """Un bar o negocio cliente de la plataforma.

    Hereda de ``TenantMixin`` (django-tenants), que aporta el campo
    ``schema_name`` y la lógica de creación de esquemas. Cada instancia crea
    automáticamente su propio esquema de PostgreSQL al guardarse.

    Atributos heredados relevantes:
        schema_name: nombre del esquema de PostgreSQL (único, máx. 63 chars).
    """

    class Plan(models.TextChoices):
        """Planes de suscripción disponibles.

        Todos incluyen un número base de mesas; por cada mesa adicional se cobra
        un precio extra (ver ``PlanPrice.extra_table_price``). El mínimo son 8
        mesas (no se venden bares de menos mesas).
        """

        PRO = "pro", "Pro"
        PLUS = "plus", "Plus"
        PREMIUM = "premium", "Premium"

    class SubscriptionStatus(models.TextChoices):
        """Estados del ciclo de vida de la suscripción."""

        TRIALING = "trialing", "En registro"
        ACTIVE = "active", "Activo"
        PAST_DUE = "past_due", "Vencido"
        CANCELED = "canceled", "Cancelado"

    class Genre(models.TextChoices):
        """Géneros musicales del bar (usados por el AutoDJ)."""

        VALLENATO = "vallenato", "Vallenato"
        REGGAETON = "reggaeton", "Reggaetón"
        SALSA = "salsa", "Salsa"
        CUMBIA = "cumbia", "Cumbia"
        RANCHERA = "ranchera", "Ranchera"
        POP_LATINO = "pop_latino", "Pop latino"
        ROCK_ESPANOL = "rock_espanol", "Rock en español"
        ELECTRONICA = "electronica", "Electrónica"
        CROSSOVER = "crossover", "Variado"
        POPULAR = "popular", "Música popular"
        BANDA = "banda", "Banda"
        NORTENA = "nortena", "Norteña"
        BACHATA = "bachata", "Bachata"
        MERENGUE = "merengue", "Merengue"
        TROPICAL = "tropical", "Tropical"
        CHAMPETA = "champeta", "Champeta"
        CORRIDOS = "corridos", "Corridos"
        CUSTOM = "custom", "Otro (personalizado)"

    # django-tenants crea el esquema automáticamente al guardar el tenant.
    auto_create_schema = True
    auto_drop_schema = False

    # --- Identidad y contacto -------------------------------------------------
    name = models.CharField("nombre del bar", max_length=120)
    slug = models.CharField(
        "slug único",
        max_length=63,
        unique=True,
        db_index=True,
        help_text="Identificador único en la URL y subdominio (solo minúsculas, números y guiones).",
    )
    owner_email = models.EmailField("email del dueño")
    phone = models.CharField("teléfono", max_length=30, blank=True)
    address = models.TextField("dirección", blank=True)
    logo_url = models.URLField("URL del logo", blank=True)

    # --- Suscripción y pagos --------------------------------------------------
    plan = models.CharField("plan", max_length=20, choices=Plan.choices, default=Plan.PRO)
    subscription_status = models.CharField(
        "estado de suscripción",
        max_length=20,
        choices=SubscriptionStatus.choices,
        default=SubscriptionStatus.TRIALING,
    )
    wompi_subscription_id = models.CharField(
        "ID de suscripción en Wompi", max_length=100, blank=True, null=True
    )
    wompi_card_token = models.CharField(
        "token de tarjeta tokenizada (nunca datos de tarjeta)",
        max_length=255,
        blank=True,
        null=True,
    )
    next_billing_date = models.DateField("próxima fecha de facturación", null=True, blank=True)

    # --- Configuración del negocio -------------------------------------------
    max_tables = models.PositiveIntegerField("número máximo de mesas", default=8)
    included_tables = models.PositiveIntegerField(
        "mesas incluidas en el plan",
        default=8,
        help_text="Mesas cubiertas por el precio base del plan. Las mesas por encima de este número se cobran aparte.",
    )
    requests_per_hour_limit = models.PositiveIntegerField(
        "límite de peticiones por mesa por hora", default=2
    )
    crossfade_enabled = models.BooleanField("crossfade activado", default=False)
    autodj_enabled = models.BooleanField("AutoDJ activado", default=True)
    genre = models.CharField(
        "género musical",
        max_length=20,
        choices=Genre.choices,
        default=Genre.CROSSOVER,
        help_text="Género del bar; el AutoDJ pide música acorde a este estilo.",
    )
    custom_genre = models.CharField(
        "género personalizado",
        max_length=100,
        blank=True,
        help_text="Texto libre usado por el AutoDJ cuando el género es 'custom' (ej. 'baladas románticas').",
    )

    # --- Afiliación comercial -------------------------------------------------
    vendor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="brought_tenants",
        verbose_name="vendedor",
        help_text="Mercaderista que trajo/afilió este bar (vacío si fue directo).",
    )

    created_at = models.DateTimeField("creado", auto_now_add=True)
    updated_at = models.DateTimeField("actualizado", auto_now=True)

    class Meta:
        verbose_name = "Tenant (bar)"
        verbose_name_plural = "Tenants (bares)"

    def __str__(self) -> str:
        return self.name

    def save(self, *args, **kwargs):
        """Garantiza que ``schema_name`` siempre coincida con el slug.

        django-tenants usa ``schema_name`` como identificador del esquema; lo
        sincronizamos con ``slug`` para que sean consistentes.
        """
        if not self.schema_name:
            self.schema_name = self.slug
        super().save(*args, **kwargs)

    @property
    def is_active(self) -> bool:
        """Indica si el tenant tiene acceso activo a la plataforma."""
        return self.subscription_status == self.SubscriptionStatus.ACTIVE

    @property
    def days_until_due(self) -> int | None:
        """Días que faltan para la próxima facturación (negativo = vencido).

        ``None`` cuando el bar no tiene fecha límite configurada.
        """
        if self.next_billing_date is None:
            return None
        return (self.next_billing_date - timezone.localdate()).days

    @property
    def access_status(self) -> str:
        """Estado de acceso según la fecha límite y el período de gracia.

        Valores: ``sin_fecha`` (no hay vencimiento configurado), ``activo``,
        ``gracia`` (vencido pero dentro del período de gracia), ``vencido`` y
        ``cancelado``.
        """
        if self.subscription_status == self.SubscriptionStatus.CANCELED:
            return "cancelado"
        if self.next_billing_date is None:
            return "sin_fecha"

        days = self.days_until_due
        grace_days = int(getattr(settings, "SUBSCRIPTION_GRACE_DAYS", 5))
        if days is None or days >= 0:
            return "activo"
        if days >= -grace_days:
            return "gracia"
        return "vencido"

    @property
    def access_blocked(self) -> bool:
        """Indica si el servicio del bar debe bloquearse por falta de pago.

        Solo se bloquea cuando la política está activa
        (``ENFORCE_SUBSCRIPTION_EXPIRY``) y el bar tiene una fecha límite
        vencida (más allá del período de gracia) o está cancelado. Los bares sin
        fecha configurada nunca se bloquean automáticamente.
        """
        if not getattr(settings, "ENFORCE_SUBSCRIPTION_EXPIRY", False):
            return False
        return self.access_status in ("vencido", "cancelado")

    @property
    def monthly_total(self):
        """Precio mensual total = precio base del plan + mesas extra.

        Las mesas por encima de ``included_tables`` se cobran al precio por mesa
        adicional definido en ``PlanPrice``. El mínimo de mesas es 8 (incluidas).
        """
        price = PlanPrice.objects.filter(plan=self.plan, is_active=True).first()
        if price is None:
            return 0
        base = price.monthly_price
        extra = max(0, self.max_tables - price.included_tables)
        return base + (extra * price.extra_table_price)

    @property
    def extra_tables(self):
        """Número de mesas adicionales (por encima de las incluidas)."""
        price = PlanPrice.objects.filter(plan=self.plan, is_active=True).first()
        if price is None:
            return 0
        return max(0, self.max_tables - price.included_tables)


class Domain(DomainMixin):
    """Relación entre un subdominio y su tenant.

    Hereda de ``DomainMixin``, que aporta los campos ``domain``, ``tenant`` e
    ``is_primary``. El middleware de django-tenants usa esta tabla para resolver
    qué esquema usar según el host de la petición.
    """

    class Meta:
        verbose_name = "Dominio"
        verbose_name_plural = "Dominios"

    def __str__(self) -> str:
        return self.domain


class PlanPrice(models.Model):
    """Precio mensual de cada plan (fuente de verdad para el cobro).

    Centraliza el precio base del plan, el número de mesas incluidas y el precio
    por cada mesa adicional, para que el cálculo financiero sea automático y
    coherente (ej. Pro $60.000 COP con 8 mesas incluidas, +$10.000 por mesa extra).
    """

    plan = models.CharField(
        "plan", max_length=20, choices=Tenant.Plan.choices, unique=True
    )
    monthly_price = models.DecimalField("precio mensual (COP)", max_digits=12, decimal_places=2)
    included_tables = models.PositiveIntegerField("mesas incluidas", default=8)
    extra_table_price = models.DecimalField(
        "precio por mesa adicional (COP)", max_digits=12, decimal_places=2, default=10000
    )
    is_active = models.BooleanField("vigente", default=True)

    class Meta:
        verbose_name = "Precio de plan"
        verbose_name_plural = "Precios de planes"

    def __str__(self) -> str:
        return f"{self.get_plan_display()} - ${self.monthly_price}"


class TenantUsageDaily(models.Model):
    """Uso agregado de un bar por día (señal de que el servicio está en uso).

    Vive en el esquema público (``core``) para que el superadmin pueda comparar
    todos los bares desde un solo lugar. Se alimenta de eventos ligeros de la
    TV, el AutoDJ, la reproducción y las peticiones de los clientes.

    Es una foto "aproximada" del uso diario: sirve para detectar bares que
    dejaron de usar el sistema, comparar actividad entre bares y ver si un bar
    vencido sigue operando.
    """

    tenant = models.ForeignKey(
        "core.Tenant",
        on_delete=models.CASCADE,
        related_name="usage_days",
        verbose_name="bar",
    )
    date = models.DateField("fecha", db_index=True)

    first_seen = models.DateTimeField("primera actividad", null=True, blank=True)
    last_seen = models.DateTimeField("última actividad", null=True, blank=True)

    tv_pings = models.PositiveIntegerField("latidos de TV", default=0)
    dashboard_pings = models.PositiveIntegerField("latidos del dashboard", default=0)
    songs_played = models.PositiveIntegerField("canciones reproducidas", default=0)
    song_requests = models.PositiveIntegerField("peticiones de clientes", default=0)
    autodj_songs = models.PositiveIntegerField("canciones del AutoDJ", default=0)
    last_event = models.CharField("último evento", max_length=40, blank=True)

    class Meta:
        verbose_name = "Uso diario del bar"
        verbose_name_plural = "Uso diario de los bares"
        unique_together = ("tenant", "date")
        ordering = ("-date",)
        indexes = [models.Index(fields=["tenant", "date"])]

    def __str__(self) -> str:
        return f"{self.tenant.name} - {self.date}"

    @property
    def is_active_day(self) -> bool:
        """Indica si hubo actividad real ese día (música, peticiones o pantalla)."""
        return bool(
            self.songs_played
            or self.song_requests
            or self.tv_pings
            or self.autodj_songs
            or self.dashboard_pings
        )
