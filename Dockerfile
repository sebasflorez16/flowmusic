# Dockerfile de producción para desplegar el backend desde la RAÍZ del monorepo.
#
# Railway construye este archivo cuando el servicio tiene como Root Directory la
# raíz del repo (el caso actual). Copia solo `backend/` dentro de la imagen y
# reutiliza el mismo `entrypoint.sh` (migraciones + collectstatic + uvicorn).
#
# Si más adelante cambias el Root Directory del servicio a `backend`, Railway
# usará `backend/Dockerfile` y `backend/railway.toml` (ambos siguen vigentes).
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    DJANGO_SETTINGS_MODULE=config.settings.production

WORKDIR /app

# Dependencias del sistema para compilar psycopg y otras extensiones.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential libpq-dev curl && rm -rf /var/lib/apt/lists/*

# Instala primero las dependencias para aprovechar la caché de capas de Docker.
COPY backend/requirements ./requirements
RUN pip install --no-cache-dir -r requirements/production.txt

# Copia el código del backend y el entrypoint.
COPY backend/ .

# Railway usa un usuario no-root por defecto; damos permisos sobre /app.
RUN useradd -m musicflow && chown -R musicflow:musicflow /app
USER musicflow

EXPOSE 8000

CMD ["./entrypoint.sh"]
