import { DatasetName, NodeName, ParamName, type CommandRequest } from "@pokus/contracts";
import { Option, Schema } from "effect";

/**
 * What the fake runner is told to do: a `# fake:` line in a node's source, holding JSON. It is
 * the runner's own format, spelled out here because the suite knows the server only by its API.
 * A script the runner cannot read fails its run.
 */
export interface FakeScript {
  readonly writes?: ReadonlyArray<{
    readonly dataset: string;
    readonly columns: ReadonlyArray<string>;
  }>;
  readonly charts?: ReadonlyArray<{
    readonly dataset: string;
    readonly columns: ReadonlyArray<string>;
  }>;
  readonly params?: ReadonlyArray<string>;
  /** How long the run takes, in milliseconds. Short here: the runner's own default is 1 s. */
  readonly delay?: number;
  readonly outcome?: { readonly _tag: "fail"; readonly message: string };
}

export const fakeSource = (script: FakeScript): string =>
  `# fake: ${JSON.stringify({ delay: 10, ...script })}\n`;

export const datasetName = Schema.decodeUnknownSync(DatasetName);
export const nodeName = Schema.decodeUnknownSync(NodeName);
export const paramName = Schema.decodeUnknownSync(ParamName);

type CreateNode = Extract<CommandRequest, { readonly _tag: "create_node" }>;

export const createNode = (
  kind: CreateNode["kind"],
  name: string,
  inputs: ReadonlyArray<string>,
  script: FakeScript,
): CreateNode => ({
  _tag: "create_node",
  name: nodeName(name),
  kind,
  inputs: new Set(inputs.map((input) => datasetName(input))),
  source: Option.some(fakeSource(script)),
});

/** Sales drawn from a param, summed by region, and charted: a change crosses three nodes. */
export const pipeline = {
  param: {
    _tag: "create_param",
    name: paramName("n_rows"),
    setting: { _tag: "int", min: 1, max: 100_000, step: 1, value: 100 },
  } satisfies CommandRequest,
  sales: createNode("generator", "sales", [], {
    writes: [{ dataset: "sales", columns: ["region", "amount"] }],
    params: ["n_rows"],
  }),
  byRegion: createNode("transform", "by_region", ["sales"], {
    writes: [{ dataset: "by_region", columns: ["region", "revenue"] }],
  }),
  chart: createNode("chart", "revenue", ["by_region"], {
    charts: [{ dataset: "by_region", columns: ["region", "revenue"] }],
  }),
};
