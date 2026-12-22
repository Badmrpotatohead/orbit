# Model price catalog contract

`model-prices.json` is Orbit's authoritative, additive model-price catalog. A
model key maps to `{ provider, input_cost_per_token, output_cost_per_token,
cache_read_input_token_cost?, source?, updated_at? }`. Token costs are USD per
token; `cache_read_input_token_cost` is optional. Updaters may add models and
metadata fields, but must not replace known entries with guessed rates.
