import { getFunctions, httpsCallable } from "firebase/functions";
import app from "../firebase";
import { correlated } from "./auditCorrelation.js";

export async function saveBatchMetadata(payload) {
  const call = correlated("updateBatchMetadata", httpsCallable(getFunctions(app, "asia-southeast1"), "updateBatchMetadata"));
  const result = await call(payload);
  return result.data;
}
