declare module "virtual:arcue-samples" {
  import type { CompositionFile } from "@arcue/protocol";

  const samples: readonly {
    id: string;
    file: string;
    description: string;
    files: readonly string[];
    bytes: number;
    composition?: CompositionFile;
  }[];
  export default samples;
}
