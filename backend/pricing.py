"""Static LLM pricing table for spend accounting (USD per million tokens).

Keys must match the exact OpenRouter model id we send to the API
(e.g. ``google/gemini-2.5-flash-lite``). Unknown models cost 0.0 (logged so we
notice and add a rate). Verify rates against the OpenRouter dashboard.
"""

# (input_per_million_tokens, output_per_million_tokens)
MODEL_PRICING: dict[str, tuple[float, float]] = {
    # Default Dia model. Gemini 2.5 Flash Lite tier via OpenRouter.
    "google/gemini-2.5-flash-lite": (0.10, 0.40),
    # Handy fallbacks if the model env is ever changed.
    "google/gemini-2.5-flash": (0.30, 2.50),
    "google/gemini-2.0-flash-001": (0.10, 0.40),
    "deepseek/deepseek-v4-flash": (0.10, 0.20),
    "openai/gpt-4o-mini": (0.15, 0.60),
}

# Per-million cache-READ rate for tokens served from the upstream prompt cache.
# Empty for now (no provider pinned to a caching host); cached tokens bill at
# the full input rate until a verified discount is added.
CACHE_READ_PRICING: dict[str, float] = {}


def estimate_cost(
    model: str,
    input_tokens: int,
    output_tokens: int,
    cached_tokens: int = 0,
) -> float:
    """USD cost for one call. Returns 0.0 for unknown models."""
    rates = MODEL_PRICING.get(model)
    if not rates:
        return 0.0
    input_rate, output_rate = rates
    cached = max(0, min(cached_tokens, input_tokens))
    cache_read_rate = CACHE_READ_PRICING.get(model, input_rate)
    fresh_input = input_tokens - cached
    return (
        fresh_input * input_rate
        + cached * cache_read_rate
        + output_tokens * output_rate
    ) / 1_000_000
