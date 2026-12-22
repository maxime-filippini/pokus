"""Param values as scripts receive them, from the JSON forms in ``params.ts`` and
``distribution.ts``."""

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any

import numpy as np
import polars as pl

from pokus._errors import NodeError


@dataclass(frozen=True)
class DateRange:
    """Both ends of a ``date_range`` param, inclusive."""

    start: date
    end: date


@dataclass(frozen=True)
class CategoricalWeights:
    """Labelled categories and their relative weights, which need not sum to 1."""

    labels: tuple[str, ...]
    weights: tuple[float, ...]

    def sample(self, n: int, rng: np.random.Generator) -> pl.Series:
        """``n`` labels drawn independently, each as often as its weight says."""
        total = math.fsum(self.weights)
        drawn = rng.choice(len(self.labels), size=n, p=[weight / total for weight in self.weights])
        return pl.Series(self.labels, dtype=pl.String).gather(drawn)


def _distribution(value: Mapping[str, Any]) -> Any:
    """The frozen ``scipy.stats`` distribution, from the parameters people think in."""
    # scipy.stats takes most of a second to import, so only a script that needs it waits.
    from scipy import stats

    match value:
        case {"_tag": "normal", "mean": mean, "sd": sd}:
            return stats.norm(loc=mean, scale=sd)
        case {"_tag": "lognormal", "mu": mu, "sigma": sigma}:
            return stats.lognorm(s=sigma, scale=math.exp(mu))
        case {"_tag": "uniform", "low": low, "high": high}:
            return stats.uniform(loc=low, scale=high - low)
        case {"_tag": "exponential", "mean": mean}:
            return stats.expon(scale=mean)
        case {"_tag": "gamma", "shape": shape, "scale": scale}:
            return stats.gamma(a=shape, scale=scale)
        case {"_tag": "beta", "a": a, "b": b}:
            return stats.beta(a, b)
        case {"_tag": "poisson", "mean": mean}:
            return stats.poisson(mu=mean)
        case {"_tag": "binomial", "n": n, "p": p}:
            return stats.binom(n=n, p=p)
    raise NodeError(f"this version of pk does not know the distribution {value.get('_tag')!r}")


def param_value(value: Any) -> Any:
    """A param's value from its JSON form.

    A ``date`` param arrives as its ISO text, like a string param: a run's manifest carries
    values without their types.
    """
    match value:
        case bool() | int() | float() | str():
            return value
        case {"_tag": _}:
            return _distribution(value)
        case {"start": str(start), "end": str(end)}:
            return DateRange(date.fromisoformat(start), date.fromisoformat(end))
        case Sequence():
            return CategoricalWeights(
                labels=tuple(row["label"] for row in value),
                weights=tuple(row["weight"] for row in value),
            )
    raise NodeError("this version of pk does not know this type of param")
