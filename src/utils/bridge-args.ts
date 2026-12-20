export type ModelBridgeArgs = {
  model: string;
};

export function parseModelBridgeArgs(argv: string[]): ModelBridgeArgs {
  let model = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--model") {
      model = argv[i + 1] ?? "";
      i += 1;
    }
  }

  if (!model.trim()) {
    throw new Error("Missing required --model argument.");
  }

  return { model: model.trim() };
}
