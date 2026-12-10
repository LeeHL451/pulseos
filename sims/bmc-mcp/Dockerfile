# BMCTool MCP server for PulseOS (MIT). Runs as a non-root user and is meant to be started with a
# read-only root filesystem and no network (see README.md).
FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1 UV_PYTHON_DOWNLOADS=never

WORKDIR /opt/bmc-mcp
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-dev --no-install-project
COPY README.md ./
COPY src ./src
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked --no-dev

# Bake the 3D BrainWeb phantom into the image: the container runs without network.
RUN .venv/bin/bmc-mcp prepare-phantoms --phantoms /opt/phantoms && rm -rf /opt/phantoms/cache

RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin sim
USER 10001
ENV BMC_OUT=/data BMC_PHANTOMS=/opt/phantoms HOME=/tmp MPLCONFIGDIR=/tmp PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["/opt/bmc-mcp/.venv/bin/bmc-mcp", "serve"]
