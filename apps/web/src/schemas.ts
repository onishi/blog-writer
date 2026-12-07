// The artifact contract (packages/schema/artifact), bundled into the Worker.
import corpusArticle from "../../../packages/schema/artifact/corpus-article.schema.json";
import corpusChunk from "../../../packages/schema/artifact/corpus-chunk.schema.json";
import evaluation from "../../../packages/schema/artifact/evaluation.schema.json";
import example from "../../../packages/schema/artifact/example.schema.json";
import featureArticle from "../../../packages/schema/artifact/feature-article.schema.json";
import manifest from "../../../packages/schema/artifact/manifest.schema.json";
import preference from "../../../packages/schema/artifact/preference.schema.json";
import profileClusters from "../../../packages/schema/artifact/profile-clusters.schema.json";
import profileGlobal from "../../../packages/schema/artifact/profile-global.schema.json";
import profileScope from "../../../packages/schema/artifact/profile-scope.schema.json";

export const SCHEMAS: Record<string, unknown> = {
  manifest,
  "profile-global": profileGlobal,
  "profile-scope": profileScope,
  "profile-clusters": profileClusters,
  "feature-article": featureArticle,
  example,
  preference,
  "corpus-article": corpusArticle,
  "corpus-chunk": corpusChunk,
  evaluation,
};
