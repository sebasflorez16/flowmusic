"""Tests de las reglas que evitan errores y cortes en la reproducción.

Son tests unitarios (``SimpleTestCase``): no tocan la base de datos.
"""

from types import SimpleNamespace

from django.core.cache import cache
from django.test import SimpleTestCase

from apps.tenants.music.client_views import (
    BAD_VIDEO_KEY,
    _is_bad_video,
    _is_requestable_result,
    _requestable_error,
)


def _song(title: str = "Canción normal", duration: int = 210) -> dict:
    return {
        "youtube_id": "abc123",
        "title": title,
        "artist": "Artista",
        "duration_seconds": duration,
        "thumbnail_url": "",
    }


class RequestValidationTests(SimpleTestCase):
    """Reglas de canciones pedidas por clientes (mixes, duraciones, etc.)."""

    def test_normal_song_is_allowed(self):
        self.assertIsNone(_requestable_error("Canción normal", 210))
        self.assertTrue(_is_requestable_result(_song()))

    def test_long_mix_is_rejected(self):
        self.assertIsNotNone(_requestable_error("Mega Mix 10 canciones", 3600))
        self.assertFalse(
            _is_requestable_result(_song("Mega Mix 10 canciones", 3600))
        )

    def test_short_video_is_rejected(self):
        self.assertIsNotNone(_requestable_error("Intro", 20))
        self.assertFalse(_is_requestable_result(_song("Intro", 20)))

    def test_unknown_duration_hidden_from_search(self):
        self.assertFalse(
            _is_requestable_result(_song("Canción sin duración", 0))
        )

    def test_single_song_remix_is_allowed(self):
        # Un remix de una sola canción es válido; solo se bloquean mixes largos.
        self.assertIsNone(_requestable_error("Canción (Remix)", 240))
        self.assertTrue(_is_requestable_result(_song("Canción (Remix)", 240)))

    def test_compilation_title_is_rejected(self):
        self.assertIsNotNone(_requestable_error("1 hora de vallenatos", 300))
        self.assertFalse(
            _is_requestable_result(_song("1 hora de vallenatos", 300))
        )


class BadVideoCacheTests(SimpleTestCase):
    """Los videos que fallaron se excluyen temporalmente por bar."""

    def setUp(self):
        cache.clear()

    def test_bad_video_is_detected(self):
        tenant = SimpleNamespace(pk=1)
        key = BAD_VIDEO_KEY.format(tenant_id=tenant.pk, youtube_id="roto")
        self.assertFalse(_is_bad_video(tenant, "roto"))
        cache.set(key, 1, timeout=60)
        self.assertTrue(_is_bad_video(tenant, "roto"))

    def test_bad_video_is_per_tenant(self):
        tenant_a = SimpleNamespace(pk=1)
        tenant_b = SimpleNamespace(pk=2)
        cache.set(
            BAD_VIDEO_KEY.format(tenant_id=tenant_a.pk, youtube_id="roto"),
            1,
            timeout=60,
        )
        self.assertTrue(_is_bad_video(tenant_a, "roto"))
        self.assertFalse(_is_bad_video(tenant_b, "roto"))
