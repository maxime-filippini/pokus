"""What a script can do with ``pk``, each run by the real service."""

import json

import polars as pl
import pytest
from worker_client import OTHER_NODE_KEY, Done, Worker

DRAW = """
import polars as pl
import pokus as pk

pk.write(pl.DataFrame({"x": pk.rng().random(20), "y": pk.rng().random(20)}), "draws")
"""


@pytest.fixture(scope="module")
def orders(worker: Worker) -> str:
    """The hash of a stored dataset with a ``region`` and a ``total``."""
    done = worker.run("""
import polars as pl
import pokus as pk

pk.write(pl.DataFrame({"region": ["n", "s", "n"], "total": [1, 2, 3]}), "orders")
""")
    return done.written["orders"]["hash"]


def chart(worker: Worker, orders: str, body: str) -> Done:
    source = f'import pokus as pk\norders = pk.read("orders")\n{body}\n'
    return worker.run(source, kind="chart", inputs={"orders": orders})


def test_a_generator_writes_two_datasets(worker: Worker) -> None:
    done = worker.run("""
import polars as pl
import pokus as pk

pk.write(pl.DataFrame({"id": range(300)}), "orders")
pk.write(pl.LazyFrame({"name": ["a", "b"]}), "regions")
""")
    orders, regions = done.written["orders"], done.written["regions"]
    assert (orders["rows"], regions["rows"]) == (300, 2)
    content = done.content(orders["hash"])
    assert len(content) == orders["size"]
    assert pl.read_parquet(content)["id"].to_list() == list(range(300))
    preview = json.loads(done.content(orders["preview"]))
    assert preview["columns"] == [{"name": "id", "type": "Int64"}]
    assert preview["rows"] == [[id] for id in range(200)]


def test_a_transform_reads_its_input(worker: Worker, orders: str) -> None:
    done = worker.run(
        """
import polars as pl
import pokus as pk

orders = pk.read("orders")
pk.write(orders.group_by("region").agg(pl.col("total").sum()).sort("region"), "by_region")
""",
        kind="transform",
        inputs={"orders": orders},
    )
    content = done.content(done.written["by_region"]["hash"])
    assert pl.read_parquet(content).rows() == [("n", 4), ("s", 2)]
    assert done.result["reads"] == {"datasets": ["orders"], "params": [], "lib": []}


def test_an_undeclared_input_fails_and_is_reported(worker: Worker, orders: str) -> None:
    done = worker.run(
        'import pokus as pk\npk.read("orders")\npk.read("customers")',
        kind="transform",
        inputs={"orders": orders},
    )
    # The domain fails a run that reports it with cause `contract`, in these same words.
    assert done.message == "read dataset `customers`, which is not a declared input"
    assert done.result["reads"]["datasets"] == ["customers", "orders"]


def test_a_name_nothing_can_have_is_not_reported(worker: Worker) -> None:
    done = worker.run('import pokus as pk\npk.param("Not a name")')
    assert done.message == "read param `Not a name`, which does not exist"
    assert done.result["reads"]["params"] == []


def test_a_seed_and_a_node_always_draw_the_same(worker: Worker) -> None:
    def draws(**options: object) -> str:
        return worker.run(DRAW, **options).written["draws"]["hash"]

    first = draws()
    assert draws(name="renamed") == first
    assert draws(node=OTHER_NODE_KEY) != first
    assert draws(params={"seed": 2}) != first


def test_the_generator_goes_on_between_calls(worker: Worker) -> None:
    done = worker.run(DRAW)
    frame = pl.read_parquet(done.content(done.written["draws"]["hash"]))
    assert frame["x"].to_list() != frame["y"].to_list()
    assert done.result["reads"]["params"] == ["seed"]


def test_a_generator_can_use_another_seed_param(worker: Worker) -> None:
    source = DRAW.replace("pk.rng()", 'pk.rng(param="noise")')
    done = worker.run(source, params={"noise": 7})
    assert done.result["reads"]["params"] == ["noise"]
    assert worker.run(source, params={"noise": 0.5}).message == "param `noise` is not a seed"


def test_params_arrive_by_type(worker: Worker) -> None:
    weights = [
        {"label": "a", "weight": 3},
        {"label": "b", "weight": 0},
        {"label": "c", "weight": 1},
    ]
    done = worker.run(
        """
from datetime import date

import polars as pl
import pokus as pk

assert pk.param("rate") == 0.5
assert pk.param("count") == 3
assert pk.param("flag") is True
assert pk.param("day") == "2026-02-28"
period = pk.param("period")
assert (period.start, period.end) == (date(2026, 1, 1), date(2026, 1, 31))
weights = pk.param("weights")
assert weights.labels == ("a", "b", "c")
pk.write(pl.DataFrame({"label": weights.sample(4_000, pk.rng())}), "labels")
""",
        params={
            "rate": 0.5,
            "count": 3,
            "flag": True,
            "day": "2026-02-28",
            "period": {"start": "2026-01-01", "end": "2026-01-31"},
            "weights": weights,
        },
    )
    labels = pl.read_parquet(done.content(done.written["labels"]["hash"]))["label"]
    assert set(labels) == {"a", "c"}
    assert 0.7 < labels.to_list().count("a") / 4_000 < 0.8


def test_every_family_becomes_its_scipy_distribution(worker: Worker) -> None:
    families = {
        "normal": ({"mean": 10, "sd": 2}, 10, 2),
        "lognormal": ({"mu": 0, "sigma": 1}, 1.6487, 2.1612),
        "uniform": ({"low": 2, "high": 6}, 4, 1.1547),
        "exponential": ({"mean": 5}, 5, 5),
        "gamma": ({"shape": 4, "scale": 3}, 12, 6),
        "beta": ({"a": 2, "b": 2}, 0.5, 0.2236),
        "poisson": ({"mean": 9}, 9, 3),
        "binomial": ({"n": 100, "p": 0.5}, 50, 5),
    }
    checks = "\n".join(
        f'assert abs(pk.param("{name}").mean() - {mean}) < 1e-3\n'
        f'assert abs(pk.param("{name}").std() - {sd}) < 1e-3'
        for name, (_, mean, sd) in families.items()
    )
    done = worker.run(
        f"""
import polars as pl
import pokus as pk

{checks}
draws = pk.param("normal").rvs(size=5, random_state=pk.rng())
pk.write(pl.DataFrame({{"x": draws}}), "draws")
""",
        params={name: {"_tag": name, **given} for name, (given, _, _) in families.items()},
    )
    assert done.written["draws"]["rows"] == 5


def test_a_chart_returns_its_option_and_the_columns_it_shows(worker: Worker, orders: str) -> None:
    done = chart(
        worker,
        orders,
        """
option = {"series": [{"type": "bar", "encode": {"x": orders["region"]}}]}
pk.chart(option, data={"orders": [orders["region"], "total"]})""",
    )
    output = done.result["output"]
    assert output["data"] == [["orders", ["region", "total"]]]
    option = done.content(output["option"]["hash"])
    assert len(option) == output["option"]["size"]
    assert json.loads(option) == {"series": [{"type": "bar", "encode": {"x": "region"}}]}


def test_the_domain_s_starter_chart_runs(worker: Worker, orders: str) -> None:
    """The text of ``starterSource`` in ``packages/domain/src/workspace/nodes.ts``."""
    done = chart(
        worker,
        orders,
        """
option = {
    "dataset": {"id": "orders"},
    "xAxis": {"type": "category"},
    "yAxis": {},
    "series": [{"type": "bar"}],
}
pk.chart(option, data={"orders": orders.columns})""",
    )
    assert done.result["output"]["data"] == [["orders", ["region", "total"]]]


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("pk.chart({}, data={})", "a chart names the columns it shows"),
        ('pk.chart({}, data={"orders": []})', "none of its columns"),
        ('pk.chart({}, data={"orders": "region"})', "are a list, such as ['region']"),
        ('pk.chart({}, data={"orders": ["size"]})', "no column `size`; it has region, total"),
        ('orders["size"]', "no column `size`; it has region, total"),
        ('pk.chart({}, data={"other": ["a"]})', "shows dataset `other`, which is not a declared"),
        ("orders.to_dicts()", "reads the columns of `orders`, not its rows"),
        ('pk.chart([], data={"orders": ["total"]})', "an ECharts option is a dict, not a list"),
        ('pk.chart({"a": {1}}, data={"orders": ["total"]})', "not valid JSON: a set is not JSON"),
        ('pk.chart({"a": float("nan")}, data={"orders": ["total"]})', "not valid JSON"),
        ('pk.chart({"a": "x" * 262_144}, data={"orders": ["total"]})', "over 256 KiB"),
        ('pk.write(None, "a")', "a chart writes no datasets"),
        ("", "the script returned no chart"),
    ],
)
def test_a_chart_that_breaks_a_rule_says_which(
    worker: Worker, orders: str, body: str, message: str
) -> None:
    assert message in chart(worker, orders, body).message


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("", "the script wrote no dataset"),
        ("raise SystemExit(0)", "the script wrote no dataset"),
        ('pk.write(pl.DataFrame({"a": [1]}), "Bad name")', "is not a dataset name"),
        ('pk.write([1], "a")', "must be a polars DataFrame, not a list"),
        ('pk.write(pl.DataFrame({"": [1]}), "a")', "a column whose name is empty"),
        ('for _ in "ab": pk.write(pl.DataFrame({"a": [1]}), "a")', "already written by this run"),
        ('pk.chart({}, data={"a": ["b"]})', "a generator returns no chart"),
        ('pk.param("nope")', "read param `nope`, which does not exist"),
        ("1 / 0", "ZeroDivisionError: division by zero"),
        ("raise SystemExit(3)", "the script exited with 3"),
        ("def", "SyntaxError: "),
        ("import os; os._exit(4)", "ended its process early, with exit code 4"),
        ("import os; os.abort()", "killed by SIGABRT"),
        ('raise ValueError("😀" * 3_000)', "ValueError: 😀"),
    ],
)
def test_a_generator_that_fails_says_why(worker: Worker, body: str, message: str) -> None:
    done = worker.run(f"import polars as pl\nimport pokus as pk\n{body}\n")
    assert message in done.message
    assert len(done.message.encode("utf-16-le")) <= 2 * 2_000


def test_a_traceback_names_the_script_and_not_the_machine(worker: Worker) -> None:
    done = worker.run(
        "from lib import broken\nbroken.fail()\n",
        name="orders_gen",
        lib={"broken": "def fail():\n    raise KeyError('x')\n"},
    )
    assert done.result["log"]["tail"].splitlines()[:5] == [
        "Traceback (most recent call last):",
        '  File "orders_gen.py", line 2, in <module>',
        "    broken.fail()",
        "    ~~~~~~~~~~~^^",
        '  File "lib/broken.py", line 2, in fail',
    ]


def test_lib_imports_are_recorded(worker: Worker) -> None:
    done = worker.run(
        """
import polars as pl
import pokus as pk
from lib.stats.shapes import SIDES

pk.write(pl.DataFrame({"sides": [SIDES]}), "sides")
""",
        lib={
            "stats": "BASE = 2",
            "stats.shapes": "from lib.stats import BASE\nfrom lib.deep.er import ONE\n"
            "SIDES = BASE + ONE",
            "deep.er": "ONE = 1",
            "unused": "",
        },
    )
    assert done.result["reads"]["lib"] == ["deep.er", "stats", "stats.shapes"]
    assert pl.read_parquet(done.content(done.written["sides"]["hash"])).item() == 3


def test_a_missing_lib_module_is_reported(worker: Worker) -> None:
    done = worker.run("import lib.nope\n", lib={"other": ""})
    assert done.message == "ModuleNotFoundError: No module named 'lib.nope'"
    assert done.result["reads"]["lib"] == ["nope"]


def test_a_preview_holds_only_what_json_and_the_api_allow(worker: Worker) -> None:
    done = worker.run("""
from datetime import datetime
from decimal import Decimal

import polars as pl
import pokus as pk

frame = pl.DataFrame({
    "text": ["😀" * 1_001],
    "large": [2**60],
    "nan": [float("nan")],
    "none": [None],
    "at": [datetime(2026, 1, 2, 3, 4)],
    "list": [[1, 2]],
    "decimal": [Decimal("1.50")],
    "struct": [{f"field_{i}": i for i in range(20)}],
})
pk.write(frame, "odd")
""")
    preview = json.loads(done.content(done.written["odd"]["preview"]))
    [[text, large, nan, none, at, items, decimal, _]] = preview["rows"]
    assert text == "😀" * 500
    assert (large, nan, none, at) == (str(2**60), "nan", None, "2026-01-02T03:04:00")
    assert (items, decimal) == ("[1, 2]", "1.50")
    assert all(len(column["type"]) <= 64 for column in preview["columns"])


def test_pk_works_only_in_a_run() -> None:
    import pokus as pk

    with pytest.raises(pk.NodeError, match="only in the main process of a node run"):
        pk.read("orders")
