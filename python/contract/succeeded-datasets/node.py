from datetime import date

import polars as pl
from lib.stats.rounding import to_cents

import pokus as pk

rng = pk.rng()
n = pk.param("n_orders")
period = pk.param("period")

regions = pl.DataFrame({"region": pk.param("regions").labels})
orders = pl.DataFrame(
    {
        "id": range(n),
        "region": pk.param("regions").sample(n, rng),
        "placed": pl.date_range(period.start, period.end, eager=True).gather(
            rng.integers(0, (period.end - period.start).days + 1, n)
        ),
        "cents": [to_cents(price) for price in rng.integers(1, 100, n)],
        "late": [date.fromisoformat(pk.param("cutoff")) < period.end] * n,
    }
)

print(f"{pk.param('label')}: {orders.height} orders, demand of {pk.param('demand').mean():.0f}")
pk.write(orders, "orders")
pk.write(regions, "regions")
