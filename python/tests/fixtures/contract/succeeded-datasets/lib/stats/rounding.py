"""Rounding of prices."""


def to_cents(price: int) -> int:
    return int(price) * 100
