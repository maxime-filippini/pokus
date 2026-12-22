# pokus Python

One uv project with two parts: `pokus`, the helper library that every node imports as `pk`, and `pokus.worker`, the service that runs nodes. The library is also shipped in workspace exports as a local path dependency.

Run `uv sync` once, then `uv run pytest`. From the repository root, `pnpm lint` runs Ruff and ty here, and `pnpm test:python` runs pytest. Linux only: the worker reads `/proc`.

## Writing a node

```python
import polars as pl
import pokus as pk
from lib.stats import noise  # modules under lib/ are recorded when imported

orders = pk.read("orders")  # a declared input, as a polars DataFrame
rate = pk.param("rate")  # a param's value
rng = pk.rng()  # seeded by the workspace seed and the node's key
regions = pk.param("regions").sample(100, rng)
prices = pk.param("price").rvs(size=100, random_state=rng)

pk.write(pl.DataFrame({"region": regions, "price": prices}), "sales")
```

- **Params** arrive by type. Numbers, booleans and text come as themselves. A distribution is a frozen `scipy.stats` one, categorical weights have `.sample(n, rng)`, and a date range has `start` and `end` as dates. A single date is its ISO text, because a run's manifest carries values without their types.
- **`pk.rng()`** gives a node the same numbers for the same seed, even after a rename. Calls within a run continue one generator. `pk.rng(param="noise")` uses another seed param.
- **A chart** reads columns, not rows. `pk.read` gives it a `ChartDataset`, whose `columns` and `["region"]` can stand wherever a column's name can:

  ```python
  orders = pk.read("orders")
  option = {
      "dataset": {"id": "orders"},
      "series": [{"type": "bar", "encode": {"x": orders["region"], "y": orders["total"]}}],
  }
  pk.chart(option, data={"orders": [orders["region"], orders["total"]]})
  ```

  The option is a plain dict of at most 256 KiB. `ChartOption` and `option_json` in `_charts.py` are where the typed ECharts SDK plugs in.

- **A broken rule** raises `pk.NodeError`, whose message becomes the run's.

## The worker service

`uv run pokus-worker` listens on `http://127.0.0.1:4747`. It imports polars, numpy and scipy once, and starts every run as a copy of that warm process.

| Request | Answer |
| --- | --- |
| `GET /health` | `{"status": "ok"}` |
| `POST /runs` with `{id, node: {key, name, kind}, manifest, source, lib: {path: source}, inputs: {dataset: location}}` | 202 `{"id"}`. The same run id twice is one run |
| `POST /projections` with `{key, source: location}` | 202 `{"id"}` |
| `GET /jobs/{id}?wait=seconds` | The job's status, at once or when it stops running, after at most 60 s |
| `GET /jobs/{id}/log?from=byte` | The log as it is written, until the script ends |
| `POST /jobs/{id}/targets` with `{targets: {hash: location}}` | Stores the artifacts, then the `finished` status |
| `DELETE /jobs/{id}` | 204 once the job's processes and files are gone |

A job's status is one of:

- `{"_tag": "running"}`
- `{"_tag": "storing", "artifacts": [{kind, hash, size}]}`: the caller now says where each artifact goes. One it leaves out is taken to be stored already. If storing fails, the answer is 502 and the job keeps everything, so the caller can try again with new URLs.
- `{"_tag": "finished", "result"}`: a `RunReport` for a run, a `Projection` for a projection.
- `{"_tag": "unavailable", "reason"}`: the service could not do the job, for example because an input could not be fetched. It says nothing about the node.

Targets come after the run because an artifact's key is its hash, which nobody knows before. A presigned URL can then cover exactly one key. A location is an `http(s)` URL or an absolute path. Inputs are checked against the hash the manifest gives them.

A projection writes its columns as an uncompressed Arrow stream. One over 5 MB reports its size and offers nothing to store.

`manifest`, `key` and the results are the JSON forms (`Schema.toCodecJson`) of the domain's schemas. [`tests/fixtures/contract/`](tests/fixtures/contract) holds golden examples that these tests produce and `packages/contracts` decodes. After an intended change, such as a polars upgrade, rewrite them with `uv run pytest tests/test_contract.py --update-contract` and review the difference.

### Limits

A supervisor process owns each script and enforces its limits from outside.

- **Timeout:** counted from the script's start, so fetching inputs is not included.
- **Memory:** what the script and every process it starts hold together, checked every 50 ms. The libraries themselves take about 80 MB of it. A fast allocation can pass the cap briefly before the run is stopped.
- **Dataset size:** checked by `pk.write` inside the script, which also stops an oversized file while it is written.

Reads leave the script as they happen, one line each on file descriptor 3, so a run stopped by a limit still reports them. When a run ends in any way, or the service dies, every process it started is killed, detached ones included.

### What is isolated, and what is not

The service runs whatever Python it is sent, as the user that started it.

- **Kept from a script:** the service's environment and memory, which hold its token and presigned URLs, and any state of earlier runs.
- **Not kept from a script:** the network, the files of its user, including those of runs beside it, and signals to other processes. Nothing limits its CPU, or its disk use beyond the dataset size. The per-run sandbox comes with the Sprites runner.
- **Callers:** the service listens on loopback and refuses requests from web pages. If `POKUS_WORKER_TOKEN` is set, every request needs it as a bearer token, and listening on any other address requires it. Without one, any local user can run code as the service's user.
